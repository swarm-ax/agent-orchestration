// Differential of `select` under `providers[].max_concurrent`: stdout, exit code, ledger rows and the
// pending gate of orch.py and `runSelect` over one initial state. A deferred call writes nothing.
import assert from "node:assert/strict";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";

import {
  fixture,
  pythonSelect,
  taken,
  type Answer,
  type Box,
} from "../../tooling/parity/select-journal-fixture.ts";
import { pythonRegex } from "../parity/regex.ts";
import { runSelect } from "./entry.ts";

const RUN = pythonRegex(String.raw`(?<=--selection )[0-9a-f]{32}\b`, "g");
const SOL = "gpt-6-2-sol";
const OPUS = "claude-opus-5-5";
const NOW = "2026-11-20T21:00:00+00:00";
type Row = Record<string, unknown>;

const busy = (row: Row = {}): Row => ({
  ts: "2026-11-20T20:00:00+00:00",
  event: "select",
  repo: "orchard",
  ref: "busy",
  role: "implementer",
  provider: "codex",
  ...row,
});
const pools = (...rest: string[]): string => ["version: 1", "providers:", ...rest, ""].join("\n");
const CODEX = ["  - id: codex", "    policy: spend-first", "    max_concurrent: 1"];
const ONE = pools(...CODEX, "  - id: spare", "  - id: claude");

const task = ["--complexity", "standard", "--risk", "medium", "--now", NOW];
const offers = (...pairs: string[]): string[] => ["--available", pairs.join(",")];
const LONE = offers(`codex:${SOL}`);
const PAIR = offers(`codex:${SOL}`, `spare:${SOL}`);
const ITEM = ["--role", "implementer", "--ref", "next", "--repo", "orchard", "--run-id", "run-1"];
const REVIEW = ["--role", "reviewer", "--implementer", OPUS];
const STACKED = ["--surface-rule", "stacked"];
const LADDER = ["--role", "orchestrator", "--coordination", "1", "--now", NOW];

type Case = {
  name: string;
  args: string[];
  assets?: string;
  rows?: Row[];
  /** Text of the answer both engines give, so a case cannot pass on another path. */
  says: string;
  mask?: number;
  /** Passes `--assets` and `--ledger`, which the queue action repeats. */
  paths?: true;
  /** The only plan of the host. */
  plan?: string;
};

/** An open question about the item, asked at `asked`, and an answer given at noon. */
const question = (asked: string): string =>
  [
    "Owner thread: elsewhere",
    "Repo: orchard",
    "## Current state",
    "| ID | State | Ref | Needs owner | Threads | Decisions | Asked at | Rejected decisions |",
    "| --- | --- | --- | --- | --- | --- | --- | --- |",
    `| A | done | next | yes: Ship? | none | [{"at": "2026-11-20T12:00:00Z", "question": "Ship?", "text": "yes", "source": "there"}] | ${asked} | [] |`,
    "",
  ].join("\n");

const QUEUED = "for the next batch (instance codex at cap 1/1)";
const cases: Case[] = [
  { name: "free slot", args: [...LONE, ...task], says: "dispatch codex/" },
  { name: "busy", args: [...LONE, ...task], rows: [busy()], says: `queue this step ${QUEUED}` },
  {
    name: "explicit paths and a stale follow-up",
    args: [...LONE, ...task],
    assets:
      ONE +
      `followups:\n  - {kind: resume, ref: old, needs: "provider:codex/${SOL}", recorded_at: 2026-01-02T03:04:05+00:00}\n`,
    rows: [busy()],
    paths: true,
    says: "stale follow-up",
  },
  {
    name: "equivalent free pool",
    args: [...PAIR, ...task],
    rows: [busy()],
    says: "dispatch spare/",
  },
  {
    name: "free pool below the tier",
    args: [...offers(`codex:${SOL}`, "claude:claude-haiku-5-5"), ...task],
    rows: [busy()],
    says: QUEUED,
  },
  {
    name: "exhausted free pool",
    args: [...PAIR, ...task],
    assets: pools(...CODEX, "  - id: spare", "    status: exhausted"),
    rows: [busy()],
    says: QUEUED,
  },
  {
    name: "case variant",
    args: [...offers(`CODEX:${SOL}`), ...task],
    rows: [busy({ provider: "Codex" })],
    says: QUEUED,
  },
  {
    name: "provider instance wins over the provider",
    args: [...LONE, ...task],
    rows: [busy({ provider: "spare", provider_instance: "codex" })],
    says: QUEUED,
  },
  {
    name: "global alias",
    args: [...offers(`fast:${SOL}`), ...task],
    assets: pools(...CODEX, "    aliases: [fast]"),
    rows: [busy({ provider: "fast" })],
    says: QUEUED,
  },
  ...(
    [
      ["completed", [busy(), busy({ event: "complete", outcome: "ok" })]],
      ["held by the owner", [busy(), busy({ event: "instance-hold", provider: undefined })]],
      ["a day old", [busy({ ts: "2026-11-19T21:00:00+00:00" })]],
      ["in the future", [busy({ ts: "2026-11-20T21:00:01+00:00" })]],
      ["without a repository", [busy({ repo: undefined })]],
      ["without a ref", [busy({ ref: " " })]],
      ["without a time", [busy({ ts: "soon" })]],
      ["of an unknown role", [busy({ role: "unknown" })]],
      ["on another pool", [busy({ provider: "spare" })]],
    ] as const
  ).map(([name, rows]) => ({
    name: `receipt ${name}`,
    args: [...LONE, ...task],
    rows: [...rows],
    says: "dispatch codex/",
  })),
  ...(
    [
      ["within the day", [busy({ ts: "2026-11-19T21:00:01+00:00" })]],
      ["without an offset", [busy({ ts: "2026-11-20T20:00:00" })]],
      ["without a role", [busy({ role: undefined })]],
      ["completed in another repository", [busy(), busy({ event: "complete", repo: "grove" })]],
      ["completed by another role", [busy(), busy({ event: "complete", role: "reviewer" })]],
      ["whose ref needs quoting", [busy({ ref: "a b's" })]],
    ] as const
  ).map(([name, rows]) => ({
    name: `receipt ${name}`,
    args: [...LONE, ...task],
    rows: [...rows],
    says: QUEUED,
  })),
  {
    name: "a renamed repository releases its slot",
    args: [...LONE, ...task],
    assets: ONE + "preferences:\n  ledger:\n    repo_aliases: {old-orchard: orchard}\n",
    rows: [busy({ repo: "old-orchard" }), busy({ event: "complete" })],
    says: "dispatch codex/",
  },
  {
    name: "two slots, sorted occupants",
    args: [...LONE, ...task],
    assets: ONE.replace("max_concurrent: 1", "max_concurrent: 2"),
    rows: [
      busy({ ref: "z" }),
      busy({ ref: "a", repo: "zoo" }),
      busy({ ref: "a", role: "reviewer" }),
      busy({ ref: "a" }),
    ],
    says: "at cap 4/2",
  },
  {
    name: "reviewer",
    args: [...LONE, ...REVIEW, ...task],
    rows: [busy()],
    says: QUEUED,
  },
  {
    name: "reviewer on an equivalent pool",
    args: [...PAIR, ...REVIEW, ...task],
    rows: [busy()],
    says: "dispatch reviewer spare/",
  },
  {
    name: "a free reviewer of the author's family is worse",
    args: [...offers(`codex:${SOL}`, "claude:claude-sonnet-5-5"), ...REVIEW, ...task],
    rows: [busy()],
    says: QUEUED,
  },
  {
    name: "same-family wording reads the whole discovery",
    args: [
      ...offers("codex:claude-sonnet-5-5", "spare:claude-sonnet-5-5", `claude:${SOL}`),
      ...REVIEW,
      ...task,
    ],
    assets: ONE.replace("- id: claude", "- id: claude\n    status: exhausted"),
    rows: [busy()],
    says: "same-family review",
  },
  { name: "orchestrator", args: [...LONE, ...LADDER], rows: [busy()], says: QUEUED },
  {
    name: "orchestrator on an equivalent pool",
    args: [...PAIR, ...LADDER],
    rows: [busy()],
    says: "launch the orchestrator on spare/",
  },
  {
    name: "orchestrator phase on the busy pool",
    args: [...PAIR, ...LADDER, "--phase", "plan", "--current", `codex:${SOL}@high`],
    rows: [busy()],
    says: QUEUED,
  },
  { name: "item", args: [...LONE, ...ITEM, ...task], says: "dispatch codex/", mask: 0 },
  {
    name: "item keeps its own slot",
    args: [...LONE, ...ITEM, ...task],
    rows: [busy({ ref: "next" })],
    says: "dispatch codex/",
    mask: 0,
  },
  {
    name: "item on an equivalent pool",
    args: [...PAIR, ...ITEM, ...task],
    rows: [busy()],
    says: "dispatch spare/",
    mask: 1,
  },
  {
    name: "a busy pool that does not win is still counted",
    args: [...PAIR, ...ITEM, ...task],
    assets: ONE.replace("spend-first", "normal").replace(
      "id: spare",
      "id: spare\n    policy: spend-first",
    ),
    rows: [busy()],
    says: "dispatch spare/",
    mask: 1,
  },
  {
    name: "queued item",
    args: [...LONE, ...ITEM, ...task],
    rows: [busy()],
    says: `queue next ${QUEUED}`,
  },
  {
    name: "queued item with an earlier decision",
    args: [...LONE, ...ITEM, ...task],
    rows: [busy()],
    plan: question("2026-11-20T13:00:00Z"),
    says: "earlier decision",
  },
  {
    name: "a decision to reuse comes before the queue",
    args: [...LONE, ...ITEM, ...task],
    rows: [busy()],
    plan: question("2026-11-20T12:00:00Z"),
    says: "reuse decision above",
  },
  {
    name: "queued item beside a cooldown",
    args: [...PAIR, ...ITEM, ...task],
    assets: pools(
      ...CODEX,
      "  - id: spare",
      "    aliases: [second]",
      "    groups:",
      "      - name: premium",
      `        models: [${SOL}]`,
    ),
    rows: [
      busy(),
      busy({
        ref: null,
        event: "capacity",
        provider: "second",
        model: SOL,
        until: "2026-11-20T21:30:00+00:00",
      }),
    ],
    says: `queue next ${QUEUED}`,
  },
  {
    name: "queued item without a run",
    args: [...LONE, ...ITEM.slice(0, -2), "--exclude-provider", "claude", ...task],
    rows: [busy()],
    says: `queue next ${QUEUED}`,
  },
  {
    name: "queued item in another time zone",
    args: [...LONE, ...ITEM, ...task.slice(0, -1), "2026-11-20T23:00:00+02:00"],
    rows: [busy()],
    says: `queue next ${QUEUED}`,
  },
  {
    name: "queued review",
    args: [...LONE, ...REVIEW, ...ITEM.slice(2), ...task],
    rows: [busy({ role: "reviewer" })],
    says: `queue next ${QUEUED}`,
  },
  {
    name: "review floor on an equivalent pool",
    args: [...PAIR, ...REVIEW, ...ITEM.slice(2, -2), ...task],
    rows: [busy()],
    says: "dispatch reviewer spare/",
  },
  {
    name: "an old receipt under another harness's alias",
    args: [...LONE, ...task],
    assets: pools(...CODEX, "    aliases: {other: [default]}"),
    rows: [busy({ provider: "default" })],
    says: `queue this step ${QUEUED}`,
  },
  {
    name: "orchestrator whose free pool is below the tier",
    args: [...offers(`codex:${SOL}`, "claude:claude-haiku-5-5"), ...LADDER],
    rows: [busy()],
    says: QUEUED,
  },
  // No offer meets the tier, so nothing is dispatched and the full instance changes nothing.
  ...(
    [
      ["an implementer", "codex:claude-haiku-5-5", task, [busy()], "no tier match"],
      ["an orchestrator", "codex:claude-haiku-5-5", LADDER, [busy()], "no tier match"],
      ["an emergency model", "codex:claude-fable-5-2", task, [busy()], "need"],
      ["a stacked call", "codex:claude-haiku-5-5", [...task, ...STACKED], [], "no tier match"],
    ] as const
  ).map(([name, pair, args, rows, says]) => ({
    name: `a stop for ${name}`,
    args: [...offers(pair), ...args],
    rows: [...rows],
    says,
  })),
];

/** Forms left to Python: nothing is printed, written or locked. */
const deferred: (Omit<Case, "says"> & { reason: string })[] = [
  ...["null", "1.0", "0"].map((limit) => ({
    name: `limit ${limit}`,
    args: [...LONE, ...task],
    assets: ONE.replace("max_concurrent: 1", `max_concurrent: ${limit}`),
    rows: [busy()],
    reason: limit === "1.0" ? "assets text form" : "assets shape",
  })),
  {
    name: "an alias two harnesses give to different pools",
    args: [...LONE, ...ITEM, ...task],
    assets: pools(
      ...CODEX,
      "    aliases: {other: [default]}",
      "  - id: spare",
      "    aliases: {next: [default]}",
    ),
    rows: [busy()],
    reason: "the assets file needs the full check",
  },
  {
    name: "an override on a full instance",
    args: [
      ...LONE,
      ...ITEM.slice(0, 4),
      ...task,
      "--override",
      `codex:${SOL}@high`,
      "--reason",
      "trial",
    ],
    rows: [busy()],
    reason: "instance caps",
  },
  {
    name: "orchestrator self-selection on an equivalent pool",
    args: [...PAIR, ...LADDER, "--ref", "orchestrator-self-1", "--run-id", "run-1"],
    rows: [busy()],
    reason: "instance caps",
  },
  {
    name: "an orchestrator queue",
    args: [...LONE, ...LADDER, "--ref", "orchestrator-self-1", "--run-id", "run-1"],
    rows: [busy()],
    reason: "instance caps",
  },
];

const gates = (b: Box): string => `${b.ledger}.gates.json`;

/** What a run answered and wrote; the ledger and the gate index go back to their first state. */
function outcome(b: Box, start: string, run: Omit<Answer, "rows">): Answer & { gates: unknown } {
  const answer = taken(b, start, run);
  const found: unknown = existsSync(gates(b)) ? JSON.parse(readFileSync(gates(b), "utf8")) : null;
  rmSync(gates(b), { force: true });
  return { ...answer, stdout: answer.stdout.replace(RUN, "<run>"), gates: found };
}

function inBox(
  spec: Pick<Case, "assets" | "rows" | "plan">,
  run: (b: Box, start: string) => void,
): void {
  fixture((b) => {
    writeFileSync(b.env.assetsPath, spec.assets ?? ONE);
    writeFileSync(b.ledger, (spec.rows ?? []).map((row) => JSON.stringify(row) + "\n").join(""));
    const plans = join(dirname(b.ledger), "plans");
    if (spec.plan !== undefined) {
      mkdirSync(plans, { recursive: true });
      writeFileSync(join(plans, "q.md"), spec.plan);
    }
    run(b, readFileSync(b.ledger, "utf8"));
  });
}

for (const spec of cases)
  void test(`instance caps: ${spec.name}`, () => {
    inBox(spec, (b, start) => {
      const args = [...spec.args];
      if (spec.paths === true) args.push("--assets", b.env.assetsPath, "--ledger", b.ledger);
      const oracle = pythonSelect(b, args);
      const python = outcome(b, start, {
        exit: oracle.status,
        stdout: oracle.stdout,
        stderr: oracle.stderr,
      });
      assert.ok(python.stdout.includes(spec.says), python.stdout);
      const native = runSelect(args, b.env);
      assert.equal(native.kind, "handled", JSON.stringify(native));
      const { exitCode: exit, stdout, stderr } = native;
      assert.deepEqual(outcome(b, start, { exit, stdout, stderr }), python);
      if (spec.mask === undefined) return;
      const receipt = python.rows.find((row) => (row as Row).event === "select-receipt") as Row;
      assert.equal((receipt.quota_reason_mask as Record<string, number>).capped, spec.mask);
    });
  });

for (const spec of deferred)
  void test(`instance caps defer: ${spec.name}`, () => {
    inBox(spec, (b, start) => {
      const before = readdirSync(dirname(b.ledger)).sort();
      assert.deepEqual(runSelect(spec.args, b.env), { kind: "defer", reason: spec.reason });
      assert.equal(readFileSync(b.ledger, "utf8"), start);
      assert.deepEqual(readdirSync(dirname(b.ledger)).sort(), before);
    });
  });

void test("instance caps: a slot taken before the lock is read again", () => {
  inBox({}, (b, start) => {
    const args = [...PAIR, ...ITEM, ...task];
    const taking = JSON.stringify(busy()) + "\n";
    const beforeLock = (attempt: number) => {
      if (attempt === 0) appendFileSync(b.ledger, taking);
    };
    const native = runSelect(args, { ...b.env, selectHooks: { beforeLock } });
    assert.equal(native.kind, "handled", JSON.stringify(native));
    const { exitCode: exit, stdout, stderr } = native;
    const answer = outcome(b, start + taking, { exit, stdout, stderr });
    const oracle = pythonSelect(b, args);
    assert.deepEqual(
      answer,
      outcome(b, start + taking, {
        exit: oracle.status,
        stdout: oracle.stdout,
        stderr: oracle.stderr,
      }),
    );
    assert.ok(answer.stdout.includes("dispatch spare/"), answer.stdout);
  });
});

// A row that lands before the lock may fill any limited instance, so whatever the retry would leave
// to Python is left before the first lock.
const SELF = [...LADDER, "--ref", "orchestrator-self-1", "--run-id", "run-1"];
const OVERRIDE = [
  ...ITEM.slice(0, 4),
  ...task,
  "--override",
  `codex:${SOL}@high`,
  "--reason",
  "trial",
];
const SCOPED = "    aliases: {other: [default]}";
const FLAT = "https:-github.com-acme-orchard-pull-42";
const races: (Omit<Case, "says"> & { row?: Row; says?: string })[] = [
  { name: "orchestrator self-selection", args: [...LONE, ...SELF] },
  { name: "override", args: [...LONE, ...OVERRIDE] },
  { name: "tracked implementer", args: [...LONE, ...ITEM, ...task], says: "queue next" },
  {
    name: "tracked reviewer",
    args: [...LONE, ...REVIEW, ...ITEM.slice(2), ...task],
    says: "queue next",
  },
  {
    name: "every equivalent instance has a limit",
    args: [...offers(`codex:${SOL}`, `spare:${SOL}`), ...SELF],
    assets: pools(...CODEX, "  - id: spare", "    max_concurrent: 1"),
  },
  {
    name: "an old receipt under another harness's alias",
    args: [...LONE, ...ITEM, ...task],
    assets: pools(...CODEX, SCOPED),
    row: { provider: "default" },
    says: "queue next",
  },
  {
    name: "an old receipt of an unknown provider",
    args: [...LONE, ...ITEM, ...task],
    row: { provider: "gone" },
    says: "dispatch codex/",
  },
  {
    name: "the free pool cools down",
    args: [...PAIR, ...ITEM, ...task],
    rows: [busy()],
    row: {
      event: "capacity",
      provider: "spare",
      model: SOL,
      ts: "2026-11-20T20:59:00+00:00",
      until: "2026-11-20T21:30:00+00:00",
    },
    says: "queue next",
  },
  {
    name: "a flattened occupant",
    args: [...LONE, ...ITEM, ...task],
    row: { ref: FLAT },
    says: `--ref ${FLAT}`,
  },
];

for (const spec of races)
  void test(`instance caps race: ${spec.name}`, () => {
    inBox(spec, (b, start) => {
      const taking = JSON.stringify(busy(spec.row)) + "\n";
      const locked: number[] = [];
      const beforeLock = (attempt: number) => {
        locked.push(attempt);
        if (attempt === 0) appendFileSync(b.ledger, taking);
      };
      const native = runSelect(spec.args, { ...b.env, selectHooks: { beforeLock } });
      if (spec.says === undefined) {
        assert.deepEqual([native, locked], [{ kind: "defer", reason: "instance caps" }, []]);
        assert.equal(readFileSync(b.ledger, "utf8"), start);
        assert.deepEqual(readdirSync(dirname(b.ledger)).sort(), [
          "assets.yaml",
          "ledger.jsonl",
          "plans",
        ]);
        return;
      }
      assert.equal(native.kind, "handled", JSON.stringify(native));
      const { exitCode: exit, stdout, stderr } = native;
      if (locked.length === 0) appendFileSync(b.ledger, taking);
      const answer = outcome(b, start + taking, { exit, stdout, stderr });
      const oracle = pythonSelect(b, spec.args);
      const python = { exit: oracle.status, stdout: oracle.stdout, stderr: oracle.stderr };
      assert.deepEqual(answer, outcome(b, start + taking, python));
      assert.ok(answer.stdout.includes(spec.says), answer.stdout);
    });
  });
