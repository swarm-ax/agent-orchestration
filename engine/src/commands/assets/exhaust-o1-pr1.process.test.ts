// O1 PR 1: `--available @file`, existing resume follow-ups, due follow-ups on a worker dispatch and
// the selection-flag refusals, each against the Python oracle.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { skillFile } from "../../skill-dir.ts";
import { resetWrite, writeGuard } from "../../slice-router/wrote.ts";
import { runExhaust } from "./exhaust.ts";
import { assetsLockPath } from "./lock.ts";

const NOW = "2026-12-25T10:00:00+00:00";
const VERSION = readFileSync(skillFile("SKILL.md"), "utf8")
  .split("\n")
  .find((line) => line.startsWith('  version: "'))
  ?.split('"')[1];
if (VERSION === undefined) throw new Error("Missing skill version");

const YAML = `version: 1
providers:
  - id: claude
    status: ok
  - id: codex
    status: ok
`;
const EXHAUSTED = YAML.replace(
  "id: codex\n    status: ok",
  "id: codex\n    status: exhausted\n    exhausted_until: 2026-12-25T13:00:00+00:00",
);
const PAIRS = "claude:claude-sonnet-5-5,codex:gpt-6-2-sol";
const WORKER = ["--complexity", "trivial", "--risk", "low"];
const SELECT = [...WORKER, "--available", PAIRS];
const HOLD = [...WORKER, "--available", "codex:gpt-6-2-sol", "--ref", "PR-7"];
const RECORDED = "2026-12-25T08:00:00+00:00";
const followups = (...rows: string[]): string =>
  "followups:\n" + rows.map((row) => `  - ${row}\n`).join("");
const resume = (needs: string, after: string): string =>
  `{kind: resume, ref: PR-7, needs: ${needs}, after: '${after}', on_recovery: true, recorded_at: '${RECORDED}'}`;
const review = (ref: string, extra = ""): string =>
  `{kind: review, ref: ${ref}, needs: T1, recorded_at: '${RECORDED}'${extra}}`;
const CAPABILITIES = JSON.stringify({
  providers: [
    { providerInstanceId: "claude", canRunChildTask: true, models: [{ id: "claude-sonnet-5-5" }] },
    { providerInstanceId: "codex", canRunChildTask: true, models: ["gpt-6-2-sol"] },
  ],
});

type Case = {
  name: string;
  flags: string[];
  yaml?: string;
  files?: Record<string, string>;
  env?: Record<string, string>;
  says?: string;
};

function fixture(entry: Case) {
  const cwd = mkdtempSync(join(tmpdir(), "exhaust-o1-"));
  const assetsPath = join(cwd, "assets.yaml");
  writeFileSync(assetsPath, entry.yaml ?? YAML);
  mkdirSync(join(cwd, "plans"));
  for (const [name, text] of Object.entries(entry.files ?? {}))
    writeFileSync(join(cwd, name), text);
  const env = {
    AO_ENGINE: "python",
    HOME: cwd,
    TZ: "UTC",
    AO_HOST_ID: "0123456789abcdef0123456789abcdef",
    PATH: process.env.PATH,
    ...entry.env,
  };
  return { cwd, assetsPath, ledger: join(cwd, "ledger.jsonl"), env };
}

const argvOf = (entry: Case): string[] => [
  "claude",
  "resets in 1h",
  ...entry.flags,
  "--now",
  NOW,
  "--run-id",
  "same-run",
  "--repo",
  "demo",
];

function state(box: ReturnType<typeof fixture>) {
  const rows = existsSync(box.ledger)
    ? readFileSync(box.ledger, "utf8")
        .trim()
        .split("\n")
        .map((line) => {
          const row = JSON.parse(line) as Record<string, unknown>;
          delete row.idempotency_key;
          return row;
        })
    : [];
  return { assets: readFileSync(box.assetsPath, "utf8"), rows };
}

const run = (box: ReturnType<typeof fixture>, entry: Case) => {
  resetWrite();
  return runExhaust([...argvOf(entry), "--assets", box.assetsPath], {
    ...box,
    skillVersion: VERSION,
    durable: false,
  });
};

const PAUSED = `# Paused

<!-- orch:paused {"ref PR-9":{"since":"${RECORDED}","reason":"wait"}} -->

| id | title | status | ref |
|---|---|---|---|
| 1 | one | pending | PR-9 |
`;
const T3 = { T3CODE_THREAD_ID: "thread-1" };

const CASES: Case[] = [
  {
    name: "pairs file with comments",
    flags: [...WORKER, "--available", "@offers.txt"],
    files: { "offers.txt": "claude:claude-sonnet-5-5 # one\n\ncodex:gpt-6-2-sol\n" },
    says: "dispatch ",
  },
  {
    name: "capabilities JSON under t3",
    flags: [...WORKER, "--available=@offers.json"],
    files: { "offers.json": CAPABILITIES },
    env: T3,
    says: "dispatch ",
  },
  {
    name: "comment-only file records the lockout alone",
    flags: ["--available", "@offers.txt"],
    files: { "offers.txt": "# none\n" },
  },
  {
    name: "missing file",
    flags: [...WORKER, "--available", "@absent.txt"],
    says: "error: --available file absent.txt is not readable",
  },
  { name: "empty path", flags: [...WORKER, "--available", "@"], says: "--available file @" },
  {
    name: "broken JSON",
    flags: [...WORKER, "--available", "@offers.json"],
    files: { "offers.json": "{" },
    says: "(not valid JSON)",
  },
  {
    name: "resume already scheduled",
    flags: HOLD,
    yaml: EXHAUSTED + followups(resume("T1", "2026-12-25T13:02:00+00:00")),
    says: "followup already scheduled",
  },
  {
    name: "resume already scheduled with a numeric on_recovery",
    flags: HOLD,
    yaml:
      EXHAUSTED +
      followups(
        resume("T1", "2026-12-25T13:02:00+00:00").replace("on_recovery: true", "on_recovery: 1"),
      ),
    says: "followup already scheduled",
  },
  {
    name: "resume updated",
    flags: HOLD,
    yaml:
      EXHAUSTED + followups(review("PR-1"), resume("T2", "2026-12-26T00:00:00+00:00"), review("x")),
    says: "reschedule its wakeup",
  },
  {
    name: "resume appended beside other rows",
    flags: HOLD,
    yaml: EXHAUSTED + followups(review("PR-1")),
    says: "followup recorded",
  },
  {
    name: "due follow-ups on a dispatch",
    flags: SELECT,
    yaml: YAML + followups(review("PR-1"), review("PR-2"), resume("T1", "2026-12-25T09:00:00Z")),
    says: "followup due: [review]",
  },
  {
    name: "follow-ups that are not due",
    flags: SELECT,
    yaml:
      YAML +
      followups(
        "{kind: review, ref: old, needs: T1, recorded_at: '2026-10-01T00:00:00+00:00'}",
        "{kind: resume, ref: later, needs: T1, after: '2026-12-26T00:00:00+00:00'}",
      ),
  },
  {
    name: "paused plan holds its follow-up",
    flags: SELECT,
    yaml: YAML + followups(review("PR-9"), review("PR-2")),
    files: { "plans/p.md": PAUSED },
    says: "followup due:",
  },
  {
    name: "a reviewer dispatch prints no due lines",
    flags: [...SELECT, "--role", "reviewer", "--implementer", "claude-sonnet-5-5"],
    yaml: YAML + followups(review("PR-1")),
  },
  {
    name: "the orchestrator ladder prints no due lines",
    flags: ["--self", "--coordination", "0", "--available", PAIRS],
    yaml: YAML + followups(review("PR-1")),
  },
  ...[
    ["--self", "--coordination", "0", "--complexity", "trivial", "--available", PAIRS],
    ["--self", "--coordination", "0", "--role", "implementer", "--available", PAIRS],
    ["--self", "--available", PAIRS],
    ["--role", "orchestrator", "--coordination", "0", "--ui", "--available", PAIRS],
    ["--role", "orchestrator", "--available", PAIRS],
    [...SELECT, "--coordination", "1"],
    ["--coordination", "1"],
    [...SELECT, "--role", "reviewer"],
    [...SELECT, "--role", "implementer", "--implementer", "claude-sonnet-5-5"],
    ["--role", "reviewer"],
  ].map((flags) => ({ name: `refusal ${flags.join(" ")}`, flags, says: "error: " })),
];

await test("exhaust O1 PR 1 matches the Python oracle", async (t) => {
  for (const entry of CASES) {
    await t.test(entry.name, () => {
      const [py, ts] = [fixture(entry), fixture(entry)];
      try {
        const oracle = spawnSync(
          "python3",
          [
            "-I",
            "-B",
            skillFile("scripts/orch.py"),
            "exhaust",
            ...argvOf(entry),
            "--assets",
            py.assetsPath,
          ],
          { cwd: py.cwd, env: py.env, encoding: "utf8", timeout: 15_000 },
        );
        assert.equal(oracle.error, undefined);
        if (entry.says !== undefined)
          assert.ok(oracle.stdout.includes(entry.says), oracle.stdout + oracle.stderr);
        const result = run(ts, entry);
        assert.equal(result.status, "handled", JSON.stringify(result));
        assert.equal(result.exitCode, oracle.status);
        assert.equal(result.stdout, oracle.stdout);
        assert.equal(result.stderr, oracle.stderr);
        assert.deepEqual(state(ts), state(py));
      } finally {
        for (const box of [py, ts]) rmSync(box.cwd, { recursive: true, force: true });
      }
    });
  }
});

await test("exhaust O1 PR 1 still defers without writing", async (t) => {
  const cases: (Case & { reason: string })[] = [
    {
      name: "capabilities JSON with no harness",
      flags: [...WORKER, "--available", "@offers.json"],
      files: { "offers.json": CAPABILITIES },
      reason: "capabilities JSON implies harness",
    },
    {
      name: "undated follow-up on a hold",
      flags: HOLD,
      yaml: EXHAUSTED + followups("{kind: review, ref: PR-1, needs: T1}"),
      reason: "follow-ups: an undated entry, which Python stamps",
    },
    {
      name: "non-text resume ref",
      flags: HOLD,
      yaml: EXHAUSTED + followups(`{kind: resume, ref: 7, recorded_at: '${RECORDED}'}`),
      reason: "a follow-up ref needs Python",
    },
  ];
  for (const entry of cases) {
    await t.test(entry.name, () => {
      const box = fixture(entry);
      try {
        const result = run(box, entry);
        assert.equal(result.status, "defer", JSON.stringify(result));
        assert.equal(result.reason, entry.reason);
        assert.equal(writeGuard(["exhaust"]), undefined);
        assert.equal(existsSync(assetsLockPath(box.assetsPath)), false);
        assert.deepEqual(state(box), { assets: entry.yaml ?? YAML, rows: [] });
      } finally {
        rmSync(box.cwd, { recursive: true, force: true });
      }
    });
  }
});
