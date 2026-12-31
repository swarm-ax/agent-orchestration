// Differential process tests for `select` handling review correction and range update paths.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";

import {
  fixture,
  jsonLine,
  provenRound,
  taken,
  type Box,
} from "../../tooling/parity/select-journal-fixture.ts";
import { invocation } from "../slice-router/wire-root.ts";
import { writeGuard } from "../slice-router/wrote.ts";
import { runSelect } from "./entry.ts";

const ref = "github.com/acme/orchard#7";
const offers = "claude:claude-sonnet-5-5,codex:gpt-6-2-sol";
const script = join(import.meta.dirname, "../../../skills/agent-orchestration/scripts/orch.py");
const POLICY_BASE = "## Orchestration\n\n- Repo-name: orchard\n";
const ONCE = '- Review-options: {"post_cap_fix_review":"once"}\n';
const NEVER = '- Review-options: {"post_cap_fix_review":"never"}\n';
const ON_CAP = (mode: string) => `- Review-options: {"on_cap":"${mode}"}\n`;

const git = (b: Box, ...args: string[]) =>
  execFileSync("git", ["-c", "user.name=test", "-c", "user.email=test@example.invalid", ...args], {
    cwd: b.work,
    env: b.env.env,
    encoding: "utf8",
  }).trim();

function pythonSelect(b: Box, args: string[], lead: readonly string[]) {
  const result = spawnSync("python3", ["-I", script, ...lead, "select", ...args], {
    cwd: b.work,
    env: { ...b.env.env, _AO_HANDED_OFF: "1" },
    encoding: "utf8",
    timeout: 60_000,
  });
  assert.ifError(result.error);
  return result;
}

function clearLocks(ledger: string) {
  const folder = dirname(ledger);
  for (const name of readdirSync(folder)) {
    if (name.includes(".lock")) rmSync(join(folder, name), { force: true });
  }
}

function stableLedger(b: Box, start: string) {
  const tail = readFileSync(b.ledger, "utf8").slice(start.length);
  if (tail === "") return "";
  return tail
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => {
      const row = JSON.parse(line) as Record<string, unknown>;
      if ("ts" in row) row.ts = "dynamic";
      if ("idempotency_key" in row) row.idempotency_key = "dynamic";
      return JSON.stringify(row);
    })
    .join("\n");
}

function setupRepo(b: Box, policy = ONCE, checkoutPolicy = POLICY_BASE) {
  const commit = (file: string, body: string) => {
    writeFileSync(join(b.work, file), body);
    git(b, "add", ".");
    git(b, "commit", "-qm", "test");
    return git(b, "rev-parse", "HEAD");
  };
  const base = commit("AGENTS.md", POLICY_BASE + policy);
  git(b, "checkout", "-qb", "feature");
  writeFileSync(join(b.work, "AGENTS.md"), checkoutPolicy);
  mkdirSync(join(b.work, "src"));
  const fork = commit("other", "work");
  const head = commit("src/code", "change");
  git(b, "commit", "--allow-empty", "-qm", "same-tree");
  const sameTree = git(b, "rev-parse", "HEAD");
  git(b, "update-ref", "refs/remotes/origin/main", base);
  git(b, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
  return { base, fork, head, sameTree };
}

const id = () => provenRound(0).ref_identity;

const roundRows = (count: number, base: string, head: string) =>
  Array.from({ length: count }, (_, i) =>
    provenRound(i, 7, undefined, { base, head, implementer: "claude-opus-5-5" }),
  );

const capRow = (base: string, head: string, extra: Record<string, unknown> = {}) => ({
  event: "review-cap",
  ts: "2026-03-01T15:00:00+00:00",
  ref,
  repo: "orchard",
  ref_identity: id(),
  decision: "final-review",
  base,
  head,
  ...extra,
});

const v1Cap = (base: string, head: string, extra: Record<string, unknown> = {}) =>
  capRow(base, head, {
    cycle: "cycle-1",
    cap_v1: 1,
    spend_run: "run-20",
    candidate: "ORIGINAL",
    fix_origin: null,
    ...extra,
  });

const finalRow = (base: string, head: string, extra: Record<string, unknown> = {}) =>
  provenRound(9, 7, undefined, {
    run_id: "final-1",
    base,
    head,
    implementer: "claude-opus-5-5",
    model: "gpt-6-2-sol",
    provider: "codex",
    effort: "high",
    result: "clean",
    cap_decision: "land",
    ...extra,
  });

function adjudication(
  head: string,
  findingId: string,
  originalClass: string,
  adjudicatedClass: string,
  runId = "final-1",
) {
  const data: Record<string, string> = {
    actor_role: "orchestrator",
    adjudicated_class: adjudicatedClass,
    evidence_ref: "src/code:1",
    fencing_token: head,
    finding_id: findingId,
    note: "resolved",
    original_class: originalClass,
    reason_code: "unreachable_guard",
    ref,
    repo: "orchard",
    round_run_id: runId,
  };
  const canonical =
    "{" +
    Object.entries(data)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([k, v]) => `${JSON.stringify(k)}: ${JSON.stringify(v)}`)
      .join(", ") +
    "}";
  const adjudicationId = createHash("sha256").update(canonical, "utf8").digest("hex");
  return {
    adjudicationId,
    event: {
      event: "ReviewFindingAdjudicated",
      ts: "2026-03-01T16:00:00+00:00",
      data: { ...data, adjudication_id: adjudicationId },
    },
  };
}

type RangeCase = {
  name: string;
  testHarness?: true;
  policy?: string;
  checkoutPolicy?: string;
  role?: "reviewer" | "implementer";
  finalFlag?: boolean;
  useHead?: "head" | "fork" | "sameTree";
  tipAtFork?: boolean;
  includeAssetsFlag?: boolean;
  extraArgs?: string[];
  rows: (r: {
    base: string;
    fork: string;
    head: string;
    sameTree: string;
  }) => Record<string, unknown>[];
  expectExit: number;
  expectStdout?: string;
  expectZeroWrites?: boolean;
  expectDefer?: string;
  expectWriteGuard?: string;
};

const baseArgs = (b: Box, spec: RangeCase, base: string, head: string): string[] => [
  "--role",
  spec.role ?? "reviewer",
  "--ref",
  ref,
  "--repo-dir",
  ".",
  ...(spec.role === "implementer" ? [] : ["--implementer", "claude-opus-5-5"]),
  "--complexity",
  "trivial",
  "--risk",
  "low",
  "--available",
  offers,
  "--base",
  base,
  "--head",
  head,
  ...(spec.finalFlag === false ? [] : ["--final-review"]),
  ...(spec.includeAssetsFlag === true ? ["--assets", b.env.assetsPath] : []),
  ...(spec.extraArgs ?? []),
];

const cases: RangeCase[] = [
  {
    name: "final-review selection recovery",
    testHarness: true,
    policy: ONCE,
    rows: ({ base, head }) => [...roundRows(3, base, head), v1Cap(base, head)],
    expectExit: 3,
    expectStdout: "orch.py select",
    expectZeroWrites: true,
  },
  {
    name: "final-review recovery from an incomplete range",
    testHarness: true,
    checkoutPolicy: POLICY_BASE + ONCE,
    policy: ONCE,
    tipAtFork: true,
    rows: ({ base, head }) => [...roundRows(3, base, head), v1Cap(base, head)],
    expectExit: 3,
    expectStdout: "recover the full PR range with orch.py land-check",
    expectZeroWrites: true,
  },

  {
    name: "cap_v1 + final-review + correction disabled returns DISABLED",
    policy: NEVER,
    includeAssetsFlag: true,
    rows: ({ base, head }) => [...roundRows(3, base, head), v1Cap(base, head)],
    expectExit: 3,
    expectStdout: "restore post_cap_fix_review to once",
    expectZeroWrites: true,
  },
  {
    name: "cap_v1 + final-review + under cap returns DISABLED",
    policy: ONCE,
    rows: ({ base, head }) => [...roundRows(1, base, head), v1Cap(base, head)],
    expectExit: 3,
    expectStdout: "restore post_cap_fix_review to once",
    expectZeroWrites: true,
  },
  {
    name: "cap_v1 + base/head without --final-review returns cap_action preserving --assets/--repo-dir",
    policy: ONCE,
    finalFlag: false,
    includeAssetsFlag: true,
    rows: ({ base, head }) => [...roundRows(3, base, head), v1Cap(base, head)],
    expectExit: 3,
    expectStdout: "--cap --ref",
    expectZeroWrites: true,
  },
  {
    name: "cap_v1 + close-and-redesign + range returns close-and-redesign cap_action",
    policy: ONCE,
    includeAssetsFlag: true,
    rows: ({ base, head }) => [
      ...roundRows(3, base, head),
      v1Cap(base, head, { decision: "close-and-redesign" }),
    ],
    expectExit: 3,
    expectStdout: "--cap --ref",
    expectZeroWrites: true,
  },
  {
    name: "cap_v1 close-and-redesign overrides later cap_v1 final-review with range",
    policy: ONCE,
    rows: ({ base, head }) => [
      ...roundRows(3, base, head),
      v1Cap(base, head, { decision: "close-and-redesign" }),
      v1Cap(base, head, { decision: "final-review" }),
    ],
    expectExit: 3,
    expectStdout: "--cap --ref",
    expectZeroWrites: true,
  },
  {
    name: "cap_v1 + ask + range returns ask cap_action",
    policy: ONCE,
    includeAssetsFlag: true,
    rows: ({ base, head }) => [...roundRows(3, base, head), v1Cap(base, head, { decision: "ask" })],
    expectExit: 3,
    expectStdout: "report it to the user with the evidence",
    expectZeroWrites: true,
  },
  {
    name: "cap_v1 + bound worker_run (no selection) without final returns pending record step",
    testHarness: true,
    policy: ONCE,
    includeAssetsFlag: true,
    rows: ({ base, head }) => [
      ...roundRows(3, base, head),
      v1Cap(base, head),
      v1Cap(base, head, { worker_run: "final-1" }),
    ],
    expectExit: 3,
    expectStdout: "worker final-1; run orch.py review-round",
    expectZeroWrites: true,
  },
  {
    name: "cap_v1 + bound worker_run + foreign implementation emits scope advisory",
    policy: ONCE,
    includeAssetsFlag: true,
    rows: ({ base, head }) => [
      { event: "implementation", repo: "grove", ref: "#7" },
      ...roundRows(3, base, head),
      v1Cap(base, head),
      v1Cap(base, head, { selection: "sel-1", worker_run: "final-1" }),
    ],
    expectExit: 3,
    expectStdout: `advisory: ${ref} (scope) current=distinct shadow=unresolved\naction: worker final-1; run orch.py review-round`,
    expectZeroWrites: true,
  },
  {
    name: "cap_v1 + bound worker_run + selection without final returns pending record step with --selection",
    policy: ONCE,
    includeAssetsFlag: true,
    rows: ({ base, head }) => [
      ...roundRows(3, base, head),
      v1Cap(base, head),
      v1Cap(base, head, { selection: "sel-1", worker_run: "final-1" }),
    ],
    expectExit: 3,
    expectStdout: "--selection sel-1",
    expectZeroWrites: true,
  },
  {
    name: "cap_v1 + bound final land (same head) returns rerun land-check",
    policy: ONCE,
    rows: ({ base, head }) => [
      ...roundRows(3, base, head),
      v1Cap(base, head),
      v1Cap(base, head, { selection: "sel-1", worker_run: "final-1" }),
      finalRow(base, head, { cap_cycle: "cycle-1", cap_selection: "sel-1" }),
    ],
    expectExit: 3,
    expectStdout: "rerun land-check for the recorded final verdict",
    expectZeroWrites: true,
  },
  {
    name: "cap_v1 + bound final close-and-redesign returns rerun land-check",
    policy: ONCE,
    rows: ({ base, head }) => [
      ...roundRows(3, base, head),
      v1Cap(base, head),
      v1Cap(base, head, { selection: "sel-1", worker_run: "final-1" }),
      finalRow(base, head, {
        cap_decision: "close-and-redesign",
        cap_cycle: "cycle-1",
        cap_selection: "sel-1",
      }),
    ],
    expectExit: 3,
    expectStdout: "rerun land-check for the recorded final verdict",
    expectZeroWrites: true,
  },
  {
    name: "cap_v1 fix_origin + final land + unresolved blocking finding holds with close-and-redesign",
    testHarness: true,
    policy: ONCE,
    includeAssetsFlag: true,
    rows: ({ base, fork, head }) => [
      ...roundRows(3, base, fork),
      v1Cap(base, head, { candidate: "FIX", fix_origin: [base, head] }),
      v1Cap(base, head, {
        candidate: "FIX",
        fix_origin: [base, head],
        selection: "sel-1",
        worker_run: "final-1",
      }),
      finalRow(base, head, {
        result: "findings",
        finding_classes: { security: 1 },
        cap_cycle: "cycle-1",
        cap_selection: "sel-1",
      }),
    ],
    expectExit: 3,
    expectStdout: "corrected review has findings; run orch.py review-round --cap",
    expectZeroWrites: true,
  },
  {
    name: "cap_v1 fix_origin + final land + adjudicated resolved finding allows land-check rerun",
    policy: ONCE,
    rows: ({ base, fork, head }) => {
      const adj = adjudication(head, "F1", "security", "follow-up");
      return [
        ...roundRows(3, base, fork),
        v1Cap(base, head, { candidate: "FIX", fix_origin: [base, head] }),
        v1Cap(base, head, {
          candidate: "FIX",
          fix_origin: [base, head],
          selection: "sel-1",
          worker_run: "final-1",
        }),
        adj.event,
        finalRow(base, head, {
          result: "findings",
          finding_classes: { security: 1 },
          items: [
            {
              finding_id: "F1",
              original_class: "security",
              original_reach: "reachable",
            },
          ],
          adjudication_ids: [adj.adjudicationId],
          cap_cycle: "cycle-1",
          cap_selection: "sel-1",
        }),
      ];
    },
    expectExit: 3,
    expectStdout: "rerun land-check for the recorded final verdict",
    expectZeroWrites: true,
  },
  {
    name: "cap_v1 fix_origin + final land + clean result allows land-check rerun",
    policy: ONCE,
    rows: ({ base, fork, head }) => [
      ...roundRows(3, base, fork),
      v1Cap(base, head, { candidate: "FIX", fix_origin: [base, head] }),
      v1Cap(base, head, {
        candidate: "FIX",
        fix_origin: [base, head],
        selection: "sel-1",
        worker_run: "final-1",
      }),
      finalRow(base, head, { result: "clean", cap_cycle: "cycle-1", cap_selection: "sel-1" }),
    ],
    expectExit: 3,
    expectStdout: "rerun land-check for the recorded final verdict",
    expectZeroWrites: true,
  },
  {
    name: "cap_v1 + mismatched cap_cycle holds with restore message",
    policy: ONCE,
    rows: ({ base, head }) => [
      ...roundRows(3, base, head),
      v1Cap(base, head),
      v1Cap(base, head, { selection: "sel-1", worker_run: "final-1" }),
      finalRow(base, head, { cap_cycle: "wrong-cycle", cap_selection: "sel-1" }),
    ],
    expectExit: 3,
    expectStdout: "restore the bound final verdict and its original reservation",
    expectZeroWrites: true,
  },
  {
    name: "cap_v1 + unexecuted final verdict holds with restore message",
    policy: ONCE,
    rows: ({ base, head }) => [
      ...roundRows(3, base, head),
      v1Cap(base, head),
      v1Cap(base, head, { selection: "sel-1", worker_run: "final-1" }),
      finalRow(base, head, {
        unexecuted: ["tests"],
        cap_cycle: "cycle-1",
        cap_selection: "sel-1",
      }),
    ],
    expectExit: 3,
    expectStdout: "restore the verdict for the exact bound review",
    expectZeroWrites: true,
  },
  {
    name: "cap_v1 + returning to prior bound slot with changed fix origin asks to restore PR head",
    policy: ONCE,
    useHead: "fork",
    includeAssetsFlag: true,
    rows: ({ base, fork, head }) => [
      ...roundRows(3, base, fork),
      v1Cap(base, fork),
      v1Cap(base, fork, { selection: "sel-1", worker_run: "final-1" }),
      v1Cap(base, head, { candidate: "FIX", fix_origin: [base, head] }),
    ],
    expectExit: 3,
    expectStdout: "restore PR head",
    expectZeroWrites: true,
  },
  {
    name: "cap_v1 + returning to prior bound slot with unchanged patch emits cap_command",
    testHarness: true,
    policy: ONCE,
    useHead: "sameTree",
    includeAssetsFlag: true,
    rows: ({ base, head, sameTree }) => [
      ...roundRows(3, base, head),
      v1Cap(base, sameTree),
      v1Cap(base, sameTree, { selection: "sel-1", worker_run: "final-1" }),
      v1Cap(base, head),
    ],
    expectExit: 3,
    expectStdout: "run orch.py review-round --cap",
    expectZeroWrites: true,
  },
  {
    name: "cap_v1 + final land + moved head defers fail-closed",
    policy: ONCE,
    useHead: "head",
    rows: ({ base, fork }) => [
      ...roundRows(3, base, fork),
      v1Cap(base, fork),
      v1Cap(base, fork, { selection: "sel-1", worker_run: "final-1" }),
      finalRow(base, fork, { cap_cycle: "cycle-1", cap_selection: "sel-1" }),
    ],
    expectExit: 3,
    expectZeroWrites: true,
    expectDefer: "review correction or range update",
  },
  {
    name: "cap_v1 falsy + final-review with enabled correction matches Python snapshot hold",
    policy: ONCE,
    rows: ({ base, head }) => [...roundRows(3, base, head), v1Cap(base, head, { cap_v1: false })],
    expectExit: 3,
    expectStdout: "restore version 1 review-cap snapshots",
    expectZeroWrites: true,
  },
  {
    name: "cap_v1 falsy + final-review with disabled correction defers fail-closed",
    policy: NEVER,
    rows: ({ base, head }) => [...roundRows(3, base, head), v1Cap(base, head, { cap_v1: false })],
    expectExit: 0,
    expectDefer: "review correction or range update",
  },
  {
    name: "legacy cap_decision close-and-redesign + disabled correction returns cap_action",
    policy: NEVER,
    includeAssetsFlag: true,
    rows: ({ base, head }) => [
      ...roundRows(3, base, head),
      capRow(base, head, { worker_run: "final-1" }),
      finalRow(base, head, { cap_decision: "close-and-redesign" }),
    ],
    expectExit: 3,
    expectStdout: "--cap --ref",
    expectZeroWrites: true,
  },
  {
    name: "legacy cap_decision close-and-redesign + enabled correction returns rerun land-check",
    policy: ONCE,
    rows: ({ base, head }) => [
      ...roundRows(3, base, head),
      capRow(base, head, { worker_run: "final-1" }),
      finalRow(base, head, { cap_decision: "close-and-redesign" }),
    ],
    expectExit: 3,
    expectStdout: "rerun land-check for the recorded final verdict",
    expectZeroWrites: true,
  },
  {
    name: "legacy cap_decision land + same head + disabled correction returns cap_action",
    policy: NEVER,
    includeAssetsFlag: true,
    rows: ({ base, head }) => [
      ...roundRows(3, base, head),
      capRow(base, head, { worker_run: "final-1" }),
      finalRow(base, head),
    ],
    expectExit: 3,
    expectStdout: "--cap --ref",
    expectZeroWrites: true,
  },
  {
    name: "legacy cap_decision land + same head + enabled correction returns rerun land-check",
    policy: ONCE,
    rows: ({ base, head }) => [
      ...roundRows(3, base, head),
      capRow(base, head, { worker_run: "final-1" }),
      finalRow(base, head),
    ],
    expectExit: 3,
    expectStdout: "rerun land-check for the recorded final verdict",
    expectZeroWrites: true,
  },
  {
    name: "legacy cap_decision land + moved head defers fail-closed",
    policy: NEVER,
    useHead: "head",
    rows: ({ base, fork }) => [
      ...roundRows(3, base, fork),
      capRow(base, fork, { worker_run: "final-1" }),
      finalRow(base, fork),
    ],
    expectExit: 3,
    expectZeroWrites: true,
    expectDefer: "review correction or range update",
  },
  {
    name: "no caps + unrelated cap_decision round under cap stays open",
    policy: NEVER,
    finalFlag: false,
    rows: ({ base, head }) => [...roundRows(1, base, head), finalRow(base, head)],
    expectExit: 0,
    expectStdout: "action: dispatch",
  },
  {
    name: "no caps + unrelated cap_decision round at cap holds with cap_action",
    policy: NEVER,
    finalFlag: false,
    includeAssetsFlag: true,
    rows: ({ base, head }) => [...roundRows(3, base, head), finalRow(base, head)],
    expectExit: 3,
    expectStdout: "--cap --ref",
    expectZeroWrites: true,
  },
  ...(["ask", "close-and-redesign", "final-review"] as const).map((mode) => ({
    name: `no caps + unrelated cap_decision at cap honors on_cap=${mode}`,
    policy: ON_CAP(mode),
    checkoutPolicy: POLICY_BASE + ON_CAP(mode),
    finalFlag: false,
    rows: ({ base, head }: { base: string; fork: string; head: string }) => [
      ...roundRows(3, base, head),
      finalRow(base, head),
    ],
    expectExit: 3,
    expectStdout: mode === "ask" ? "report it to the user with the evidence" : "--cap --ref",
    expectZeroWrites: true,
  })),
  {
    name: "open slot: legacy unbound final-review + unrelated cap_decision allows --final-review",
    policy: NEVER,
    rows: ({ base, head }) => [
      ...roundRows(3, base, head),
      capRow(base, head),
      finalRow(base, head),
    ],
    expectExit: 0,
    expectStdout: "action: dispatch",
  },
  {
    name: "held cap: legacy unbound final-review + unrelated cap_decision without --final-review holds",
    policy: NEVER,
    finalFlag: false,
    rows: ({ base, head }) => [
      ...roundRows(3, base, head),
      capRow(base, head),
      finalRow(base, head),
    ],
    expectExit: 3,
    expectStdout: "--cap --ref",
    expectZeroWrites: true,
  },
  {
    name: "implementer role + cap_v1 + range defers at review target parser",
    policy: NEVER,
    role: "implementer",
    includeAssetsFlag: true,
    rows: ({ base, head }) => [...roundRows(3, base, head), v1Cap(base, head)],
    expectExit: 3,
    expectStdout: "--cap --ref",
    expectZeroWrites: true,
    expectDefer: "select review target needs Python",
  },
  {
    name: "override on held cap_v1 + range defers fail-closed",
    policy: NEVER,
    extraArgs: ["--override", "codex:gpt-6-2-sol@high", "--reason", "owner override"],
    rows: ({ base, head }) => [...roundRows(3, base, head), v1Cap(base, head)],
    expectExit: 3,
    expectZeroWrites: true,
    expectDefer: "flag needs argparse",
  },
];

for (const { spec, lead } of cases.flatMap((entry) => [
  { spec: entry, lead: [] },
  ...(entry.testHarness === true ? [{ spec: entry, lead: ["--harness=demo"] }] : []),
])) {
  await test(`select review correction: ${spec.name} ${lead.join(" ")}`.trimEnd(), () =>
    fixture((b) => {
      const coords = setupRepo(b, spec.policy ?? ONCE, spec.checkoutPolicy ?? POLICY_BASE);
      if (spec.tipAtFork === true) git(b, "update-ref", "refs/remotes/origin/main", coords.fork);
      const head =
        spec.useHead === "fork"
          ? coords.fork
          : spec.useHead === "sameTree"
            ? coords.sameTree
            : coords.head;
      const start = spec.rows(coords).map(jsonLine).join("");
      writeFileSync(b.ledger, start);
      const args = baseArgs(b, spec, coords.base, head);
      const p = pythonSelect(b, args, lead);
      assert.equal(p.status, spec.expectExit, `python: ${p.stdout}\n${p.stderr}`);
      if (spec.expectStdout !== undefined) {
        const expected =
          lead.length === 0
            ? spec.expectStdout
            : spec.expectStdout.replace("orch.py ", "orch.py --harness demo ");
        assert.ok(p.stdout.includes(expected), `python stdout: ${p.stdout}`);
      }
      const pyBytes = stableLedger(b, start);
      if (spec.expectZeroWrites === true) assert.equal(pyBytes, "", `python wrote: ${pyBytes}`);
      const expected = taken(b, start, { exit: p.status, stdout: p.stdout, stderr: p.stderr });

      writeFileSync(b.ledger, start);
      clearLocks(b.ledger);
      const call = invocation([...lead, "select", ...args], b.env.env);
      const result = runSelect(args, { ...b.env, ...call });
      if (spec.expectDefer !== undefined) {
        assert.deepEqual(result, { kind: "defer", reason: spec.expectDefer });
        assert.equal(readFileSync(b.ledger, "utf8"), start);
        assert.equal(writeGuard(["select", ...args]), spec.expectWriteGuard);
        return;
      }
      assert.equal(result.kind, "handled", JSON.stringify(result));
      assert.equal(stableLedger(b, start), pyBytes);
      assert.deepEqual(
        taken(b, start, { exit: result.exitCode, stdout: result.stdout, stderr: result.stderr }),
        expected,
      );
    }),
  );
}
