import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";

import { runDispatchCheck } from "./entry.ts";

const root = new URL("../../../", import.meta.url).pathname;
const oracle = process.env.ORCH_BIN ?? "";
const orch =
  oracle !== ""
    ? { file: oracle, lead: [] as string[] }
    : { file: "python3", lead: [join(root, "skills/agent-orchestration/scripts/orch.py")] };

const NOW = "2026-03-02T12:00:00+00:00";
const rung = "claude:claude-opus-5-5@high";

type Fields = Record<string, unknown>;
const receipt = (over: Fields = {}): Fields => ({
  event: "select-receipt",
  ts: "2026-03-02T11:00:00+00:00",
  repo: "r",
  ref: "x",
  run_id: "sel-1",
  role: "implementer",
  complexity: "standard",
  risk: "low",
  rubric: null,
  rung,
  service_tier: "default",
  candidates: [rung],
  provider_instance: "claude",
  score_breakdown: { [rung]: { capability: 1.5, measured_cost: [1, 2.5] } },
  provisional: false,
  ...over,
});
const lines = (...rows: (Fields | string)[]): string =>
  rows.map((row) => (typeof row === "string" ? row : JSON.stringify(row)) + "\n").join("");
const archive = "ledger.jsonl.archive-0000000000000001";
const paused = (
  records: Record<string, string>,
  table = [
    "| ID | Item | State | PR / issue | Needs owner | Threads | Note | After | Updated |",
    "| --- | --- | --- | --- | --- | --- | --- | --- | --- |",
    "| 12 | Prune | pending | #12 | | | | | |",
  ],
): Record<string, string> => ({
  "plans/p.md": [
    "# Orchard",
    "",
    "## Current state",
    "",
    ...table,
    "",
    "- Repo: o/r",
    `<!-- orch:paused ${JSON.stringify(records)} -->`,
    "",
  ].join("\n"),
});
const whole = "hold plan p until the owner resumes it";
const only = (over: Fields = {}): Fields => ({ home: { "ledger.jsonl": lines(receipt(over)) } });

type Case = {
  name: string;
  extra?: string[];
  args?: string[];
  home?: Record<string, string>;
  /** Symlinks in `home`: name to target, relative to the link. */
  links?: Record<string, string>;
  work?: Record<string, string>;
  ref?: string;
  git?: boolean;
  environment?: boolean;
  defers?: boolean;
  reason?: string;
  tz?: string;
  oracleSays?: string;
};

const assets = `version: 1
preferences:
  pay_per_use: never
  ledger:
    usage_enabled: true
    rotate_bytes: 25000000
providers:
  - id: claude
    aliases: [claude-alt]
    models: [claude-opus-5-5]
  - id: codex
`;
const ttl = (value: string): string =>
  `preferences:\n  selection:\n    receipt_ttl_hours: ${value}\n`;
const flowTtl = (value: string): string =>
  `preferences:\n  selection: {receipt_ttl_hours: ${value}}\n`;
const stale = { ts: "2026-02-28T11:00:00+00:00" };
const bound = { event: "select", run_id: "sel-1", worker_run: "run-1", ts: NOW };

const invalid: [string, Fields][] = [
  ["no repo", { repo: undefined }],
  ["numeric repo", { repo: 1 }],
  ["no ref", { ref: undefined }],
  ["numeric ref", { ref: 1 }],
  ["unknown role", { role: "boss" }],
  ["unknown complexity", { complexity: "medium" }],
  ["null complexity for a worker", { complexity: null }],
  ["no risk", { risk: undefined }],
  ["unknown risk", { risk: "none" }],
  ["provisional text", { provisional: "no" }],
  ["unknown tier", { service_tier: "turbo" }],
  ["no rubric", { rubric: undefined }],
  ["short rubric", { rubric: { size: 1 } }],
  ["rubric score out of range", { rubric: scores(3) }],
  ["rubric bool", { rubric: scores(true) }],
  ["rung without effort", { rung: "claude:m" }],
  ["no candidates", { candidates: [] }],
  ["candidates not a list", { candidates: rung }],
  ["first candidate differs", { candidates: ["a:b@low", rung] }],
  ["repeated candidate", { candidates: [rung, rung] }],
  ["scores for other rungs", { score_breakdown: { "a:b@low": { capability: 1 } } }],
  ["scores not a map", { score_breakdown: [] }],
  ["score without capability", { score_breakdown: { [rung]: {} } }],
  ["capability text", { score_breakdown: { [rung]: { capability: "1" } } }],
  ["capability bool", { score_breakdown: { [rung]: { capability: true } } }],
  ["capability null", { score_breakdown: { [rung]: { capability: null } } }],
  ["cost not a list", { score_breakdown: { [rung]: { capability: 1, measured_cost: 1 } } }],
  ["cost text", { score_breakdown: { [rung]: { capability: 1, measured_cost: ["1"] } } }],
];

function scores(value: unknown): Fields {
  const keys = ["size", "uncertainty", "deps", "consequences", "verification", "coordination"];
  return Object.fromEntries(keys.map((key) => [key, value]));
}

const cases: Case[] = [
  { name: "no ledger" },
  { name: "empty ledger", home: { "ledger.jsonl": "" } },
  { name: "other receipts only", home: { "ledger.jsonl": lines(receipt({ run_id: "other" })) } },
  { name: "duplicate receipts", home: { "ledger.jsonl": lines(receipt(), receipt()) } },
  {
    name: "unparseable lines are skipped",
    home: { "ledger.jsonl": lines("{oops", "[1]", "", " ") },
  },
  { name: "a BOM hides the first row", home: { "ledger.jsonl": "\ufeff" + lines(receipt()) } },
  { name: "real-shaped assets", home: { "assets.yaml": assets, "ledger.jsonl": "" } },
  {
    name: "quiet repository policy in a checkout",
    git: true,
    work: { "AGENTS.md": "# a\n\n## Orchestration\n\n- Land: just land\n- Repo-name: r\n" },
  },
  ...["", "a b", "a;b", "x".repeat(201), "%20"].map((id) => ({
    name: `invalid run ID ${JSON.stringify(id.slice(0, 8))}`,
    args: ["--ref", "x", `--selection=${id}`],
  })),
  { name: "encoded run ID", args: ["--ref", "x", "--selection", "a%252Fb"] },
  { name: "blank ref", args: ["--ref", " ", "--selection", "sel-1"] },
  { name: "unprintable ref", args: ["--ref", "a\u0001", "--selection", "sel-1"], ...only() },
  ...invalid.map(([name, over]) => ({ name: `invalid receipt: ${name}`, ...only(over) })),
  {
    name: "invalid receipt: float rubric",
    home: {
      "ledger.jsonl": lines(
        JSON.stringify(receipt({ rubric: scores(1) })).replace('"size":1', '"size":1.0'),
      ),
    },
  },
  { name: "expired receipt", ...only(stale) },
  { name: "receipt exactly at its TTL", ...only({ ts: "2026-03-01T12:00:00+00:00" }) },
  { name: "future receipt", ...only({ ts: "2026-03-02T13:00:00+00:00" }) },
  { name: "naive timestamp is UTC", ...only({ ts: "2026-03-01T11:00:00" }) },
  { name: "offset timestamp", ...only({ ts: "2026-03-02T14:00:00+01:00" }) },
  {
    name: "expired against the real clock",
    args: ["--ref", "x", "--selection", "sel-1"],
    ...only(stale),
  },
  {
    name: "short TTL preference",
    home: { "assets.yaml": ttl("1 # hour"), "ledger.jsonl": lines(receipt()) },
  },
  ...[
    ["minimum", "  selection: {receipt_ttl_hours: 1}"],
    ["whitespace and comment", "  selection:  {  receipt_ttl_hours: 1  }  # hour"],
  ].map(([name, line]) => ({
    name: `flow TTL ${name}`,
    home: { "assets.yaml": `preferences:\n${line}\n`, "ledger.jsonl": lines(receipt()) },
  })),
  {
    name: "flow TTL maximum reaches the next guard",
    defers: true,
    reason: "no environment",
    home: { "assets.yaml": flowTtl("999999999"), "ledger.jsonl": lines(receipt()) },
  },
  {
    name: "flow TTL 1000000000 reaches the next guard",
    defers: true,
    reason: "no environment",
    home: { "assets.yaml": flowTtl("1000000000"), "ledger.jsonl": lines(receipt()) },
  },
  {
    name: "flow TTL duplicate uses the last value and reaches the next guard",
    defers: true,
    reason: "no environment",
    home: { "assets.yaml": flowTtl("1, receipt_ttl_hours: 2"), "ledger.jsonl": lines(receipt()) },
  },
  {
    name: "flow TTL extra key",
    home: { "assets.yaml": flowTtl("1, other: 2"), "ledger.jsonl": lines(receipt()) },
  },
  ...[
    ["zero", "0"],
    ["negative", "-1"],
    ["float", "1.5"],
    ["over 2^31 - 1", "2147483648"],
    ["quoted", '"1"'],
    ["boolean", "true"],
  ].map(([name, value]) => ({
    name: `flow TTL deferred: ${name}`,
    defers: true,
    reason: "receipt TTL form",
    home: { "assets.yaml": flowTtl(value ?? ""), "ledger.jsonl": lines(receipt()) },
  })),
  {
    name: "flow TTL deferred: multiline",
    defers: true,
    home: { "assets.yaml": flowTtl("\n    1\n  "), "ledger.jsonl": lines(receipt()) },
  },
  {
    name: "orchestrator receipt without context",
    ...only({ ...stale, role: "orchestrator", complexity: null, risk: null, rubric: scores(2) }),
  },
  {
    name: "escalation receipt without capability",
    ...only({ ...stale, escalation: true, score_breakdown: { [rung]: { capability: null } } }),
  },
  {
    name: "observation flags defer before ledger read",
    defers: true,
    extra: [
      "--worker-run=run-1",
      "--observed=missing.json",
      "--resumed",
      "--harness=t3",
      "--role=reviewer",
      "--provider=claude",
      "--model=m",
      "--effort=high",
      "--service-tier=fast",
    ],
    ...only(stale),
  },
  {
    name: "explicit ledger",
    extra: ["--ledger", "other.jsonl"],
    work: { "other.jsonl": lines(receipt(stale)) },
  },

  { name: "accepted receipt", defers: true, ...only() },
  {
    name: "expired but bound receipt",
    defers: true,
    home: { "ledger.jsonl": lines(receipt(stale), bound) },
  },
  { name: "odd timestamp", defers: true, ...only({ ts: "2026-03-02" }) },
  { name: "impossible date", defers: true, ...only({ ts: "2026-02-30T11:00:00+00:00" }) },
  {
    name: "odd --now",
    args: ["--ref", "x", "--selection", "sel-1", "--now", "2026-03-02"],
    defers: true,
  },
  { name: "non-ASCII ref", args: ["--ref", "r\u00e9f", "--selection", "sel-1"] },
  { name: "non-ASCII run ID", args: ["--ref", "x", "--selection", "s\u00e9l"], defers: true },
  { name: "CRLF ledger without a receipt", home: { "ledger.jsonl": "{}\r\n" } },
  { name: "bare carriage return", defers: true, home: { "ledger.jsonl": "{}\r" } },
  ...[".order", ".usage.jsonl", ".rollup"].map((suffix) => ({
    name: `split ledger ${suffix}`,
    defers: true,
    home: { "ledger.jsonl": "", [`ledger.jsonl${suffix}`]: "" },
  })),
  {
    name: "ordered layout",
    defers: true,
    home: { "assets.yaml": "preferences:\n  ledger:\n    layout: ordered\n" },
  },
  { name: "harness overlays", defers: true, home: { "assets.yaml": "harnesses:\n  t3: {}\n" } },
  {
    name: "duplicate provider IDs",
    defers: true,
    home: { "assets.yaml": "providers:\n  - id: a\n  - id: A\n" },
  },
  {
    name: "zero TTL",
    defers: true,
    home: { "assets.yaml": ttl("0"), "ledger.jsonl": lines(receipt()) },
  },
  {
    name: "float TTL",
    defers: true,
    home: { "assets.yaml": ttl("2.0"), "ledger.jsonl": lines(receipt()) },
  },
  {
    name: "version floor",
    defers: true,
    work: { "AGENTS.md": "## Orchestration\n\n- Skill-version: 999.0.0\n" },
  },
  { name: "--repo-name", extra: ["--repo-name", "r"], defers: true },
  { name: "--final-review", extra: ["--final-review"], defers: true },
  { name: "--expected too", extra: ["--expected", "p:m@high"], defers: true },
  { name: "unknown role choice", extra: ["--role", "boss"], defers: true },
  { name: "empty observation file", extra: ["--observed", ""], defers: true },
  { name: "parent directory in the ledger path", extra: ["--ledger", "a/../l.jsonl"] },
  { name: "trailing slash", extra: ["--ledger", "l.jsonl/"], defers: true },
  { name: "home path", extra: ["--ledger", "~/l.jsonl"], defers: true },
  { name: "ledger is a directory", defers: true, home: { "ledger.jsonl/x": "" } },
  {
    name: "--now without an offset is local time",
    args: ["--ref", "x", "--selection", "sel-1", "--now", "2026-03-02T08:00:00"],
    tz: "ABC3:30",
    defers: true,
    oracleSays: "pass the worker turn ID in --observed or with --worker-run",
    ...only({ ts: "2026-03-02T11:00:00Z" }),
  },
  {
    name: "zero TTL with a future receipt",
    defers: true,
    oracleSays: "set preferences.selection.receipt_ttl_hours to a positive integer",
    home: {
      "assets.yaml": ttl("0"),
      "ledger.jsonl": lines(receipt({ ts: "2026-03-02T13:00:00+00:00" })),
    },
  },
  {
    name: "rotated ledger with a blank ref",
    args: ["--ref", " ", "--selection", "sel-1"],
    home: { "ledger.jsonl.archive-0000000000000001": "" },
  },
  {
    name: "receipt repeated across an archive",
    home: { [archive]: lines(receipt()), "ledger.jsonl": lines(receipt()) },
  },
  { name: "expired receipt in an archive", home: { [archive]: lines(receipt(stale)) } },
  {
    name: "receipt bound in an archive",
    defers: true,
    home: { [archive]: lines(bound), "ledger.jsonl": lines(receipt(stale)) },
  },
  {
    name: "oversized ledger with an unusable run ID",
    args: ["--ref", "x", "--selection", "bad id"],
    home: { "ledger.jsonl": " ".repeat(1024 * 1024 + 1) },
  },
  {
    name: "an observed worker and unrelated paused task",
    environment: true,
    ref: "task-beta",
    extra: ["--worker-run", "run-1", "--observed", "observed.json", "--harness", "t3"],
    work: {
      "observed.json": JSON.stringify({
        structuredContent: {
          childRunId: "run-1",
          childThreadId: "worker",
          modelSelection: {
            providerInstanceId: "claude",
            model: "claude-opus-5-5",
            options: [
              { id: "effort", value: "high" },
              { id: "fastMode", value: false },
            ],
          },
        },
      }),
    },
    home: paused({ "item 12": "wait" }),
  },
  {
    name: "an unrelated plain task beside an item pause",
    ref: "task-beta",
    home: paused({ "item 12": "wait" }),
  },
  {
    name: "an unrelated plain task beside a whole plan pause",
    ref: "task-beta",
    home: paused({ plan: "wait" }),
  },
  {
    name: "an unrelated pull URL beside an item pause",
    ref: "https://github.com/o/r/pull/7",
    home: paused({ "item 12": "wait" }),
  },
  {
    name: "an unrelated task beside a different ref pause",
    ref: "task-beta",
    home: paused({ "ref task-alpha": "wait" }),
  },
  {
    name: "a matching ref pause still defers",
    ref: "task-beta",
    home: paused({ "ref task-beta": "wait" }),
    defers: true,
    oracleSays: "hold ref p/task-beta until the owner resumes it",
  },
  {
    name: "a matching pull URL still defers",
    ref: "https://github.com/o/r/pull/12",
    home: paused({ "item 12": "wait" }),
    defers: true,
    oracleSays: "hold item p/12 until the owner resumes it",
  },
  {
    name: "a generated item identifier remains ambiguous",
    ref: "i-79403a38",
    home: paused({ "item i-79403a38": "wait" }, [
      "| Item | State | Needs owner |",
      "| --- | --- | --- |",
      "| Prune | pending | |",
    ]),
    defers: true,
    oracleSays: "hold item p/i-79403a38 until the owner resumes it",
  },
  {
    name: "a matching plain task still defers",
    ref: "task-beta",
    home: paused({ "item 12": "wait" }, [
      "| ID | Item | State | PR / issue | Needs owner |",
      "| --- | --- | --- | --- | --- |",
      "| 12 | Prune | pending | task-beta | |",
    ]),
    defers: true,
    oracleSays: "hold item p/12 until the owner resumes it",
  },
  {
    name: "an unrelated task with a sidecar still defers",
    ref: "task-beta",
    home: { ...paused({ plan: "wait" }), "plans/p.threads.json": "{}" },
    defers: true,
  },
  // Ref-only pauses that Python resolves to another row: the ref is spelled, not held.
  ...["task-beta", "1234", "i-0123abcd", "618.dc_c"].flatMap((ref) => {
    const row = (id: string, cell: string): string => `| ${id} | Work | pending | ${cell} | |`;
    const table = (mine: string): string[] => [
      "| ID | Item | State | PR / issue | Needs owner |",
      "| --- | --- | --- | --- | --- |",
      mine,
      row("B", "#7"),
    ];
    const held = (scope: string): Partial<Case> => ({
      defers: true,
      oracleSays: `hold ${scope} until the owner resumes it`,
    });
    const specs: Case[] = [
      {
        name: `an active item pause on ${ref}`,
        home: paused({ "item A": "wait" }, table(row("A", ref))),
        ...held("item p/A"),
      },
      {
        name: `an active PR pause on ${ref}`,
        home: paused({ "ref o/r#7": "wait" }, table(row("A", `${ref} #7`))),
        ...held("ref p/o/r#7"),
      },
      { name: `a lifted pause on ${ref}`, home: paused({}, table(row("A", ref))) },
      {
        name: `a pause on another item than ${ref}`,
        home: paused({ "item B": "wait" }, table(row("A", ref))),
      },
      {
        name: `a pause on another repo's number beside ${ref}`,
        home: paused({ "ref acme/other#7": "wait" }, table(row("A", `${ref} o/r#7`))),
      },
    ];
    // An expired receipt: the answer comes from the ledger, past the pause check.
    const ledger = lines(receipt({ ref, ...stale }));
    return specs.map((spec) => ({
      ...spec,
      ref,
      home: { ...spec.home, "ledger.jsonl": ledger },
    }));
  }),
  { name: "plans without a pause", home: { "plans/p.md": "# plan\n" } },
  {
    name: "linked and dangling plans",
    home: { "kept/p.md": "# plan\n" },
    links: { "plans/p.md": "../kept/p.md", "plans/q.md": "../kept/none.md" },
  },
  {
    name: "a marker outside Current state",
    ref: "#12",
    home: { "plans/p.md": `# #12\n<!-- orch:paused {"plan":"wait"} -->\n` },
  },
  ...[
    {
      name: "a paused item",
      ref: "#12",
      home: paused({ "item 12": "wait" }),
      oracleSays: "hold item p/12 until the owner resumes it",
    },
    {
      name: "a paused row label",
      ref: "o/r#12",
      home: paused({ plan: "wait" }),
      oracleSays: whole,
    },
    {
      name: "a paused URL ref with a query",
      ref: "https://github.com/o/r/pull/12?diff=split&page=2",
      home: paused({ plan: "wait" }),
      oracleSays: whole,
    },
    {
      name: "a paused escaped pipe cell",
      ref: "trim|prune",
      home: paused({ "item 1": "wait" }, [
        "| ID | Item | State | PR / issue | Needs owner |",
        "| --- | --- | --- | --- | --- |",
        "| 1 | Prune | pending | trim\\|prune | |",
      ]),
      oracleSays: "hold item p/1 until the owner resumes it",
    },
    {
      name: "a paused table without an ID column",
      ref: "i-79403a38",
      home: paused({ "item i-79403a38": "wait" }, [
        "| Item | State | Needs owner |",
        "| --- | --- | --- |",
        "| Prune | pending | |",
      ]),
      oracleSays: "hold item p/i-79403a38 until the owner resumes it",
    },
    { name: "a paused plan that names no such ref", ref: "o/r#7", home: paused({ plan: "wait" }) },
  ].map((spec) => ({ ...spec, defers: true })),
  {
    name: "a paused linked plan",
    ref: "#12",
    defers: true,
    home: { "kept/p.md": paused({ plan: "wait" })["plans/p.md"] ?? "" },
    links: { "plans/p.md": "../kept/p.md" },
  },
  {
    name: "a broken pause record",
    ref: "#99",
    defers: true,
    home: { "plans/p.md": "## Current state\n<!-- orch:paused {] -->\n" },
  },
  { name: "a plan that is a folder", defers: true, home: { "plans/p.md/x": "" } },
];

function tree(dir: string): [string, string][] {
  return readdirSync(dir, { recursive: true })
    .map(String)
    .filter((name) => !name.split("/").includes(".git"))
    .sort()
    .map((name) => {
      const path = join(dir, name);
      const file = statSync(path, { throwIfNoEntry: false })?.isFile() === true;
      return [name, file ? readFileSync(path, "latin1") : "/"];
    });
}

function lay(dir: string, files: Record<string, string>): void {
  mkdirSync(dir);
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, name)), { recursive: true });
    writeFileSync(join(dir, name), text);
  }
}

for (const spec of cases) {
  await test(`dispatch-check --selection: ${spec.name}`, () => {
    const sandbox = mkdtempSync("/tmp/dispatch-receipt-");
    try {
      const home = join(sandbox, "home");
      const work = join(sandbox, "work");
      lay(home, spec.home ?? {});
      lay(work, spec.work ?? {});
      for (const [name, target] of Object.entries(spec.links ?? {})) {
        mkdirSync(dirname(join(home, name)), { recursive: true });
        symlinkSync(target, join(home, name));
      }
      const env = {
        PATH: process.env.PATH,
        HOME: home,
        AGENT_ORCHESTRATION_ASSETS: join(home, "assets.yaml"),
        LANG: "C.UTF-8",
        PYTHONDONTWRITEBYTECODE: "1",
        _AO_HANDED_OFF: "1",
      };
      if (spec.git === true)
        assert.equal(spawnSync("git", ["init", "-q", work], { env }).status, 0);
      const args = spec.args ?? [
        "--ref",
        spec.ref ?? "x",
        "--selection",
        "sel-1",
        "--now",
        NOW,
        ...(spec.extra ?? []),
      ];
      const before = [tree(home), tree(work)];
      const actual = runDispatchCheck(args, {
        cwd: work,
        assetsPath: env.AGENT_ORCHESTRATION_ASSETS,
        repoRoot: work,
        env: spec.environment === true ? env : undefined,
      });
      assert.deepEqual([tree(home), tree(work)], before, "the port must not write");
      const python = () =>
        spawnSync(orch.file, [...orch.lead, "dispatch-check", ...args], {
          cwd: work,
          encoding: "utf8",
          input: "",
          timeout: 60_000,
          env: { ...env, TZ: spec.tz },
        });
      if (spec.defers === true) {
        assert.equal(actual.status, "defer", JSON.stringify(actual));
        if (spec.reason !== undefined)
          assert.ok(actual.reason.includes(spec.reason), actual.reason);
        if (spec.oracleSays !== undefined)
          assert.equal(python().stdout, `action: ${spec.oracleSays}\n`);
        return;
      }
      assert.equal(actual.status, "handled", JSON.stringify(actual));
      const expected = python();
      assert.deepEqual([tree(home), tree(work)], before, "the oracle must not write");
      assert.equal(actual.stdout, expected.stdout);
      assert.equal(actual.stderr, expected.stderr);
      assert.equal(actual.exitCode, expected.status);
    } finally {
      rmSync(sandbox, { recursive: true, force: true });
    }
  });
}
