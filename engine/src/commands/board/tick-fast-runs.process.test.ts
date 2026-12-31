import { runCases, tick, type Case } from "./harness.process.test.ts";
import { AT_WORK, defers, host, run, usage } from "./tick-tier-fixtures.process.test.ts";

const RUNS = "tier runs need Python";
const GRANT = "conditional or expiring fast tier settings need Python";
const row = (fields: Record<string, unknown>): string =>
  JSON.stringify({
    event: "usage",
    ts: "2026-03-04T04:00:00Z",
    source: "codex",
    tier_thread: "t-1",
    service_tier: "fast",
    ...fields,
  }) + "\n";
const approved = (...entries: string[]): string =>
  `preferences: {approved_fast: [${entries.join(", ")}]}\n`;
const ledger = (text: string, assets?: string): Partial<Case> =>
  host({ "ledger.jsonl": text, ...(assets === undefined ? {} : { "assets.yaml": assets }) });
const settings = (assets: string): Partial<Case> =>
  host({ ".codex/config.toml": 'service_tier = "fast"\n', "assets.yaml": assets });
const SEEN =
  '{"event":"friction","failure_class":"unapproved-fast-tier","thread_key":"' +
  "46e9bc3476c92ea24fb17adac6cd9cdacff7a34a5c753100787da5a29984f836" +
  '"}\n';
const TWO = [AT_WORK, { ...AT_WORK, id: "t-2" }];
const PLAN_TWO =
  "# plan\n\n## Current state\n\n- Owner thread: owner-1\n\n### Items\n" +
  "| ID | Item | State | Needs owner | Threads |\n| --- | --- | --- | --- | --- |\n" +
  "| a-1 | a-1 title | in progress | no | t-1 t-2 |\n";

const PLAN =
  "# p\n\n## Current state\n\n- Owner thread: t-1\n\n### Items\n\n" +
  "| ID | Item | State | Needs owner | Threads |\n| --- | --- | --- | --- | --- |\n" +
  "| item-7 | Poda | en curso | no | t-1 |\n";
const single = (name: string, assets: string): Case =>
  tick(name, ["p.threads.json", "--now", "2026-03-04T05:06:07Z"], {
    files: {
      "p.md": PLAN,
      "p.threads.json":
        '{"repo": "orchard", "owner_thread": "t-1", "threads": [{"id": "t-1", "ref": "item-7", "state": "running", "role": "orchestrator"}]}\n',
    },
    home: { "assets.yaml": assets, "ledger.jsonl": row({ ref: "item-7" }) },
    mutates: true,
    randomIds: true,
  });

const damagedLock = (text: string, mode: number): Partial<Case> => ({
  ...host({
    "ledger.jsonl": text,
    "ledger.jsonl.write.lock.sqlite": "not a database\n".padEnd(4096, "x"),
  }),
  homeChmods: { "ledger.jsonl.write.lock.sqlite": mode },
});

const STAMPS = [
  "2026-03-04T04:30:00.123456789Z",
  "2026-03-04T04:30:00,5Z",
  "2026-03-04 04:30:00.1234567+00:00",
  "20260304T043000Z",
  "2026-W10-3T04:30Z",
  "2026W103T0430+0000",
  "2026-03-04T04Z",
  "2026-03-04T05:30:00+01:00:30.25",
  "2026-03-04T03:30:00.999999999Z",
  "2026-03-04T03:59:59.9999999Z",
  "2026-03-04T04:30:00",
  "2026-02-30T04:30:00Z",
  "2026-03-04T04:30:00.Z",
  "2026-03-04T04:30:00z",
  "",
  null,
  5,
];
const LEDGER_STAMPS = [
  "2026-03-04T04:30:00",
  "2026-03-04T04:30:00.123456789",
  "2026-03-05",
  "20260305",
  "2026-W10-4",
  "yesterday",
  null,
  5,
];

const cases: Case[] = [
  run("a fast run beside a damaged ledger lock", damagedLock(row({}), 0o600)),
  run("a fast run beside a damaged shared ledger lock", damagedLock(row({}), 0o644)),
  run("a recorded fast run beside a damaged ledger lock", damagedLock(row({}) + SEEN, 0o600)),
  single("a single tick with a fast run", "preferences: {}\n"),
  single("a single tick with an approved fast run", approved("codex")),
  run("a fast run with a repo and a ref", ledger(row({ repo: "o/r", ref: "o/r#7" }))),
  run("a fast run with a path as its ref", ledger(row({ ref: "/a/b c" }), approved())),
  run(
    "an ultrafast run of a fast grant",
    ledger(row({ service_tier: "ultrafast" }), approved("codex")),
  ),
  run("an approved fast run", ledger(row({}), approved("codex"))),
  run(
    "a priority run of a configured pool",
    ledger(row({ service_tier: "priority" }), "providers:\n  - {id: codex, service_tier: fast}\n"),
  ),
  run(
    "a run approved until later",
    ledger(row({}), approved("{target: codex, until: 2026-03-05T00:00:00+01:00}")),
  ),
  run(
    "a run whose approval expired",
    ledger(row({}), approved("{target: codex, until: 2026-03-01T00:00:00Z}")),
  ),
  run("a run approved until a reset", ledger(row({}), approved("{target: codex, until: reset}"))),
  run(
    "a run approved on one of two native pools",
    ledger(
      row({}),
      "providers:\n  - {id: pool-a, probe: {kind: codex, codex_home: a}}\n" +
        "  - {id: pool-b, probe: {kind: codex, codex_home: b}}\n" +
        approved("pool-a"),
    ),
  ),
  run(
    "a later standard run of the thread",
    ledger(row({}) + row({ service_tier: "default", observed_at: "2026-03-04T04:30:00.5Z" })),
  ),
  run(
    "an older standard run listed last",
    ledger(row({}) + row({ service_tier: "default", ts: "2026-03-04T03:00:00Z" })),
  ),
  run("two fast threads", {
    ...host({ "ledger.jsonl": row({}) + row({ tier_thread: "t-2" }) }, {}, TWO),
    home: { "plans/p.md": PLAN_TWO, "ledger.jsonl": row({}) + row({ tier_thread: "t-2" }) },
  }),
  run("a fast run already recorded", ledger(row({}) + SEEN)),
  run(
    "a fast run beside a fast settings file",
    host({ "ledger.jsonl": row({}), ".claude/settings.json": '{"fastMode": true}\n' }),
  ),
  defers(
    "a fast run of a pool with a conditional grant",
    ledger(row({}), approved("{target: codex, when: {role: [implementer]}}")),
    RUNS,
  ),
  run("a fast run at a naive time", ledger(row({ observed_at: "2026-03-04T04:00:00" }))),
  run(
    "a fast run beyond exact microseconds",
    ledger(
      row({ observed_at: "2400-01-01T00:00:00.000001Z" }) +
        row({ service_tier: "default", observed_at: "2400-01-01T00:00:00Z" }),
    ),
  ),
  defers(
    "a fast run at hour 24",
    ledger(row({ observed_at: "2026-03-04T24:00:00Z" })),
    "an hour 24 timestamp needs Python",
  ),
  ...STAMPS.map((observed_at) =>
    run(
      `a later standard run observed at ${JSON.stringify(observed_at)}`,
      ledger(row({}) + row({ service_tier: "default", ts: "2026-03-04T03:00:00Z", observed_at })),
    ),
  ),
  ...LEDGER_STAMPS.map((ts) =>
    run(
      `a later standard run recorded at ${JSON.stringify(ts)}`,
      ledger(row({}) + row({ service_tier: "default", ts })),
    ),
  ),
  defers(
    "a fast T3 run of a model",
    ledger(row({ source: "t3", provider: "pool-x", model: "m-x" })),
    RUNS,
  ),
  run(
    "a fast default approved until later",
    settings(approved("{target: codex, until: 2026-03-05T00:00:00Z}")),
  ),
  run(
    "a fast default whose approval expired",
    settings(approved("{target: codex, until: 2026-03-01T00:00:00Z}")),
  ),
  run(
    "a fast default with a lasting and an expiring approval",
    settings(approved("codex", "{target: codex, until: 2026-03-05T00:00:00Z}")),
  ),
  run(
    "a fast default approved for a role only",
    settings(approved("{target: codex, when: {role: [reviewer]}}")),
  ),
  run("a fast default with an empty condition", settings(approved("{target: codex, when: {}}"))),
  run(
    "a fast default with a condition that is no map",
    settings(approved("{target: codex, when: 1}")),
  ),
  run("a fast default until no time", settings(approved("{target: codex, until: 5}"))),
  run("a fast default with an unknown field", settings(approved("{target: codex, extra: 1}"))),
  defers(
    "a fast default approved by headroom",
    settings(approved("{target: codex, when: {min_headroom: 10}}")),
    GRANT,
  ),
  defers(
    "a fast default approved until the next reset",
    settings(approved("{target: codex, until: next-reset}")),
    GRANT,
  ),
  run("a fast run of another thread's pool", ledger(usage("fast", "t-9"))),
];

await runCases(cases);
