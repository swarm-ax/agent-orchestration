import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  appendFileSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";

import {
  fixture,
  jsonLine,
  provenRound,
  taken,
  type Box,
} from "../../tooling/parity/select-journal-fixture.ts";
import { pythonRegex } from "../parity/regex.ts";
import { skillFile } from "../skill-dir.ts";
import { writeGuard } from "../slice-router/wrote.ts";
import { runSelect } from "./entry.ts";

const ref = "github.com/acme/orchard#7";
const offers = "claude:claude-sonnet-5-5,codex:gpt-6-2-sol";
const correction = '- Review-options: {"post_cap_fix_review":"once"}\n';
function pythonSelect(b: Box, args: string[]) {
  const script = join(import.meta.dirname, "../../../skills/agent-orchestration/scripts/orch.py");
  const result = spawnSync("python3", ["-I", script, "select", ...args], {
    cwd: b.work,
    env: { ...b.env.env, _AO_HANDED_OFF: "1" },
    encoding: "utf8",
    timeout: 60_000,
  });
  assert.ifError(result.error);
  return result;
}
const scoped =
  '- High risk: src/**\n- Review-options: {"post_cap_fix_review":"once","by_harness":{"t3":{"cross_family_high_risk":true}}}\n';
const SCOPE_EVENTS = [
  "implementation",
  "review-round",
  "select",
  "complete",
  "self-review",
] as const;
type ScopeEvent = (typeof SCOPE_EVENTS)[number];
type ForeignEvent = ScopeEvent | "review-cap";

const git = (b: Box, ...args: string[]) =>
  execFileSync("git", ["-c", "user.name=test", "-c", "user.email=test@example.invalid", ...args], {
    cwd: b.work,
    env: b.env.env,
    encoding: "utf8",
  }).trim();

type Example = {
  name: string;
  policy?: string;
  foreign?: readonly ForeignEvent[];
  final?: "open" | "absent";
  floor?: boolean;
  divergedTarget?: boolean;
  extra?: string[];
  reason?: string;
  marker?: string;
  race?: "target" | "toctou-implementation";
  exit?: number;
  rounds?: "complete" | "fix" | "other" | "bad-target" | "empty";
  snapshot?: "prior" | "broken" | "current" | "invalid";
  snapshotExtra?: Record<string, unknown>;
  rows?:
    | Record<string, unknown>[]
    | ((base: string, head: string, fork: string) => Record<string, unknown>[]);
};

function checkout(b: Box, spec: Example) {
  const commit = (file: string, body: string) => {
    writeFileSync(join(b.work, file), body);
    git(b, "add", ".");
    git(b, "commit", "-qm", "test");
    return git(b, "rev-parse", "HEAD");
  };
  const policy = "## Orchestration\n\n- Repo-name: orchard\n";
  const first = commit("AGENTS.md", policy + (spec.policy ?? correction));
  git(b, "checkout", "-qb", "feature");
  writeFileSync(join(b.work, "AGENTS.md"), policy);
  mkdirSync(join(b.work, "src"));
  const fork = commit("other", "work");
  if (spec.rounds === "empty") git(b, "commit", "--allow-empty", "-qm", "unchanged patch");
  const head = spec.rounds === "empty" ? git(b, "rev-parse", "HEAD") : commit("src/code", "change");
  git(b, "checkout", "-q", "feature");
  let tip = first;
  if (spec.divergedTarget === true) {
    git(b, "checkout", "-qb", "target", first);
    tip = commit("target", "independent target change");
    git(b, "checkout", "-q", "feature");
  }
  git(b, "update-ref", "refs/remotes/origin/main", tip);
  git(b, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
  return { base: first, head, fork };
}

function foreignLine(event: ForeignEvent): string {
  return jsonLine({
    event,
    repo: "grove",
    ref: "#7",
    ...(event === "review-round"
      ? { round: 1, result: "clean" }
      : event === "review-cap"
        ? { decision: "final-review" }
        : {}),
  });
}

function initialLedger(spec: Example, base: string, head: string, fork: string) {
  const { ref_identity } = provenRound(0);
  const cap = {
    event: "review-cap",
    ref,
    repo: "orchard",
    ref_identity,
    decision: "final-review",
    ...(spec.snapshot
      ? {
          base,
          head: spec.snapshot === "current" ? head : fork,
          cycle: "cycle-1",
          cap_v1: spec.snapshot === "invalid" ? 2 : 1,
          spend_run: spec.snapshot === "broken" ? "bad" : "run-20",
          candidate: "ORIGINAL",
          fix_origin: null,
          ...spec.snapshotExtra,
        }
      : {}),
  };
  const rounds = [0, 1, 2]
    .map((index) =>
      jsonLine(
        provenRound(index, 7, undefined, {
          base,
          head: spec.rounds === "fix" || spec.rounds === "empty" ? fork : head,
          ...(spec.rounds === "bad-target" ? { version_target: ["bad"] } : {}),
          implementer: spec.rounds === "other" ? "gpt-6-2-sol" : "claude-opus-5-5",
        }),
      ),
    )
    .join("");
  const foreign = (spec.foreign ?? []).map(foreignLine).join("");
  return (
    foreign +
    (typeof spec.rows === "function" ? spec.rows(base, head, fork) : (spec.rows ?? []))
      .map(jsonLine)
      .join("") +
    rounds +
    (spec.final === "open" ? jsonLine(cap) : "")
  );
}

function argumentsFor(spec: Example, base: string, head: string): string[] {
  return [
    "--role",
    "reviewer",
    "--ref",
    ref,
    "--repo-dir",
    ".",
    "--implementer",
    "claude-opus-5-5",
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
    "--final-review",
    ...(spec.floor === true ? [] : ["--run-id", "turn-1"]),
    ...(spec.extra ?? []),
  ];
}

function stableLedger(b: Box, start: string) {
  return readFileSync(b.ledger, "utf8")
    .slice(start.length)
    .replaceAll(
      pythonRegex(String.raw`"(ts|idempotency_key|cycle)":"[^"]*"`, "g"),
      '"$1":"dynamic"',
    );
}

function clearLocks(ledger: string) {
  const folder = dirname(ledger);
  for (const name of readdirSync(folder)) {
    if (name.includes(".lock")) rmSync(join(folder, name), { force: true });
  }
}

function expectedMarks(foreign: readonly ForeignEvent[]) {
  const readers: string[] = [];
  if (foreign.some((e) => e === "review-cap" || e === "review-round")) readers.push("cap");
  if (foreign.some((e) => e !== "review-cap")) readers.push("scope");
  return readers.map((reader) => ({ reader, current: "distinct", shadow: "unresolved" }));
}

function checkToctou(b: Box, args: string[], start: string) {
  const added = foreignLine("implementation");
  writeFileSync(b.ledger, start + added);
  const p = pythonSelect(b, args);
  assert.equal(p.status, 0, p.stdout + p.stderr);
  const expected = taken(b, start + added, { exit: p.status, stdout: p.stdout, stderr: p.stderr });
  writeFileSync(b.ledger, start);
  clearLocks(b.ledger);
  let reloads = 0;
  let locks = 0;
  b.env.selectHooks = {
    beforeLock: (attempt) => {
      locks += 1;
      if (attempt === 0) appendFileSync(b.ledger, added);
    },
    onReload: () => {
      reloads += 1;
    },
  };
  const result = runSelect(args, b.env);
  assert.equal(result.kind, "handled");
  assert.equal(locks, 2);
  assert.equal(reloads, 1);
  const actual = taken(b, start + added, {
    exit: result.exitCode,
    stdout: result.stdout,
    stderr: result.stderr,
  });
  const scopeMarks = expectedMarks(["implementation"]);
  for (const answer of [expected, actual]) {
    assert.deepEqual(
      answer.rows.map((row) => (row as Record<string, unknown>)["ref_shadow"]),
      [scopeMarks, scopeMarks],
    );
    for (const row of answer.rows as Record<string, unknown>[]) row["cycle"] = "generated";
  }
  assert.deepEqual(actual, expected);
}

function checkAnswer(b: Box, spec: Example, args: string[], head: string, start: string) {
  if (spec.race === "toctou-implementation") return checkToctou(b, args, start);
  const p = pythonSelect(b, args);
  assert.equal(p.status, spec.exit ?? 0, p.stdout + p.stderr);
  if (spec.marker !== undefined) assert.ok(p.stdout.includes(spec.marker), p.stdout);
  const bytes = stableLedger(b, start);
  const expected = taken(b, start, { exit: p.status, stdout: p.stdout, stderr: p.stderr });
  if (spec.foreign && spec.foreign.length > 0) {
    const marks = expectedMarks(spec.foreign);
    assert.deepEqual(
      expected.rows.map((row) => (row as Record<string, unknown>)["ref_shadow"]),
      [marks, marks],
    );
  }
  clearLocks(b.ledger);
  if (spec.race === "target")
    b.env.selectHooks = {
      beforeLock: () => git(b, "update-ref", "refs/remotes/origin/main", head),
    };
  if (spec.reason !== undefined && spec.race === undefined)
    b.env.selectHooks = { beforeLock: () => assert.fail("deferred after lock admission") };
  const result = runSelect(args, b.env);
  if (spec.reason !== undefined) {
    assert.deepEqual(result, { kind: "defer", reason: spec.reason });
    assert.equal(readFileSync(b.ledger, "utf8"), start);
    if (spec.race === undefined)
      assert.deepEqual(
        readdirSync(dirname(b.ledger)).filter((name) => name.includes(".lock")),
        [],
      );
    assert.equal(writeGuard(["select", ...args]), undefined);
    return;
  }
  assert.equal(result.kind, "handled", JSON.stringify(result));
  assert.equal(stableLedger(b, start), bytes);
  const actual = taken(b, start, {
    exit: result.exitCode,
    stdout: result.stdout,
    stderr: result.stderr,
  });
  if (expected.rows.length === 2 && !spec.snapshot) {
    for (const answer of [expected, actual]) {
      const [receipt, cap] = answer.rows as { cycle: string }[];
      assert.ok(receipt && cap);
      assert.match(receipt.cycle, pythonRegex(String.raw`^[a-f0-9]{32}\Z`));
      assert.equal(receipt.cycle, cap.cycle);
      receipt.cycle = cap.cycle = "generated";
    }
  }
  assert.deepEqual(actual, expected);
}

function exercise(b: Box, spec: Example) {
  const { base, head, fork } = checkout(b, spec);
  const start = initialLedger(spec, base, head, fork);
  writeFileSync(b.ledger, start);
  checkAnswer(b, spec, argumentsFor(spec, base, head), head, start);
}

const foreignCases: Example[] = [
  ...SCOPE_EVENTS.map((event): Example => ({
    name: "standalone foreign " + event + " matches Python",
    foreign: [event],
    rounds: "fix",
    final: "absent",
  })),
  ...SCOPE_EVENTS.map((event): Example => ({
    name: "foreign review-cap + " + event + " matches Python",
    foreign: ["review-cap", event],
    rounds: "fix",
    final: "absent",
  })),
  {
    name: "foreign review-cap only fast path matches Python",
    foreign: ["review-cap"],
    rounds: "fix",
    final: "absent",
  },
  {
    name: "TOCTOU foreign implementation beforeLock matches Python on retry",
    rounds: "fix",
    final: "absent",
    race: "toctou-implementation",
  },
];

const reservationCases: Example[] = [
  {
    name: "ambiguous same repository scope row defers",
    rows: [{ event: "implementation", repo: "orchard", ref: "#7" }],
    rounds: "fix",
    final: "absent",
    exit: 3,
    reason: "other rows name the pull request",
  },
  ...[null, "cap", [null], { reader: "scope" }].map((ref_shadow): Example => ({
    name: `malformed foreign ref_shadow ${JSON.stringify(ref_shadow)} matches Python`,
    rows: [{ event: "implementation", repo: "grove", ref: "#7", ref_shadow }],
    rounds: "fix",
    final: "absent",
  })),
  ...["range-diff", "unknown", null, {}].map((scope): Example => ({
    name: `foreign scope ${JSON.stringify(scope)} matches Python`,
    rows: [{ event: "implementation", repo: "grove", ref: "#7", scope }],
    rounds: "fix",
    final: "absent",
  })),
  {
    name: "malformed reservation version",
    rounds: "fix",
    snapshot: "invalid",
    final: "open",
    exit: 3,
    marker: "restore version 1 review-cap snapshots",
  },
  {
    name: "existing slot keeps its stored fields",
    rounds: "complete",
    snapshot: "current",
    final: "open",
  },
  {
    name: "scoped correction",
    policy: scoped,
    rounds: "complete",
    final: "absent",
    marker: "risk promoted",
  },
  {
    name: "unbound correction requires recovery",
    rounds: "complete",
    final: "absent",
    floor: true,
    exit: 3,
  },
  { name: "same tree with a new commit", rounds: "empty", final: "absent" },
  {
    name: "malformed historical target",
    rounds: "bad-target",
    final: "absent",
    exit: 3,
    reason: "final review correction policy",
    marker: "missing historical target",
  },
  { name: "first corrected patch", rounds: "fix", final: "absent" },
  { name: "correction replays prior reservation", rounds: "fix", snapshot: "prior", final: "open" },
  {
    name: "correction rejects inconsistent spend",
    rounds: "fix",
    snapshot: "broken",
    final: "open",
    exit: 3,
    marker: "restore the original spend receipt",
  },
  {
    name: "prior reservation with reviewer role defers to Python",
    rounds: "fix",
    snapshot: "prior",
    snapshotExtra: { role: "reviewer" },
    final: "open",
    exit: 0,
    reason: "other rows name the pull request",
  },
  {
    name: "inconsistent reservation with reviewer role defers to Python",
    rounds: "fix",
    snapshot: "broken",
    snapshotExtra: { role: "reviewer" },
    final: "open",
    exit: 0,
    reason: "other rows name the pull request",
  },
  {
    name: "blank cycle validates before spend mismatch",
    rounds: "fix",
    snapshot: "broken",
    snapshotExtra: { cycle: "  " },
    final: "open",
    exit: 3,
    marker: "empty identity or control character",
    reason: "invalid cap identity",
  },
  {
    name: "correction uses the historical author when the current author differs",
    rounds: "other",
    final: "absent",
  },
  {
    name: "target advanced independently of the reviewed branch",
    divergedTarget: true,
    rounds: "fix",
    snapshot: "prior",
    final: "open",
  },
  {
    name: "scope author blocks the remaining offer after provider exclusions",
    rounds: "fix",
    policy: '- Review-options: {"post_cap_fix_review":"once","cross_family_high_risk":"strict"}\n',
    extra: ["--risk", "high", "--exclude-provider", "claude"],
    rows: (_base, head, fork) => [
      {
        event: "implementation",
        repo: "orchard",
        ref,
        ref_identity: provenRound(0).ref_identity,
        base: fork,
        head,
        role: "implementer",
        model: "gpt-6-2-sol",
      },
    ],
    exit: 3,
    marker: "save offers including an independent reviewer",
  },
  {
    name: "correction target race",
    rounds: "complete",
    final: "absent",
    race: "target",
    reason: "unresolved review target",
  },
];

for (const spec of [...foreignCases, ...reservationCases])
  await test("select correction " + spec.name, () => fixture((b) => exercise(b, spec)));

// Python repeats `--catalog` in the dispatch-check and recovery commands of a review range.
for (const spec of [
  { name: "stored slot", rounds: "complete", snapshot: "current", final: "open" },
  { name: "replayed reservation", rounds: "fix", snapshot: "prior", final: "open" },
] satisfies Example[])
  await test(`--catalog with a ${spec.name} stays with Python`, () =>
    fixture((b) => {
      const extra = ["--catalog", skillFile("catalog.yaml")];
      const reason = "--catalog with a review range needs Python";
      exercise(b, { ...spec, extra, reason });
    }));

await test("select correction delegates verified repository transfers before locking", () =>
  fixture((b) => {
    const spec: Example = { name: "transfer", rounds: "fix", final: "absent" };
    const { base, head, fork } = checkout(b, spec);
    const start =
      initialLedger(spec, base, head, fork) +
      jsonLine({
        event: "implementation",
        repo: "grove",
        ref: "github.com/acme/grove#7",
        ref_identity: {
          version: 1,
          authority: "github.com",
          repo_path: "acme/grove",
          kind: "pr",
          item_id: "7",
          proof: { fetch: "github.com/acme/grove" },
        },
      });
    writeFileSync(b.ledger, start);
    appendFileSync(
      b.env.assetsPath,
      '\npreferences:\n  review:\n    repo_transfers:\n      "github.com/acme/grove": "github.com/acme/orchard"\n',
    );
    const args = argumentsFor(spec, base, head);
    const oracle = pythonSelect(b, args);
    assert.notEqual(oracle.status, null, oracle.stderr);
    writeFileSync(b.ledger, start);
    clearLocks(b.ledger);
    b.env.selectHooks = { beforeLock: () => assert.fail("transfer reached the lock") };
    assert.deepEqual(runSelect(args, b.env), { kind: "defer", reason: "YAML needs Python" });
    assert.equal(readFileSync(b.ledger, "utf8"), start);
    assert.equal(writeGuard(["select", ...args]), undefined);
  }));
