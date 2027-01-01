// Round 2 review differentials for `ledger-check` (F1-F3): alias target truncation/normalisation
// on "select(s) without complete", microsecond time-of-day cutoff, and large receipt_ttl_hours.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";

import { LEDGER_LOCK } from "../commands/ledger/store.ts";
import { holdLockDb } from "../commands/shared/lock-db.ts";
import { runLedgerCommand } from "./entry.ts";

const orch = new URL("../../../skills/agent-orchestration/scripts/orch.py", import.meta.url);
const NOW = ["--now", "2026-01-02T12:00:00Z"];

const line = (row: Record<string, unknown>): string =>
  JSON.stringify({ ts: "2026-01-02T03:04:05Z", event: "select", repo: "app", ...row }) + "\n";
const select = (ref: unknown, extra: Record<string, unknown> = {}): string =>
  line({ ref, ...extra });
const receipt = (extra: Record<string, unknown> = {}): string =>
  line({
    event: "select-receipt",
    run_id: "run-1",
    ref: "PR-1",
    role: "implementer",
    complexity: "standard",
    risk: "low",
    rubric: null,
    rung: "openai:gpt-5@medium",
    service_tier: "default",
    candidates: ["openai:gpt-5@medium"],
    score_breakdown: { "openai:gpt-5@medium": { capability: 1 } },
    provisional: false,
    ...extra,
  });
const daily19 = (): string =>
  Array.from({ length: 19 }, (_, at) =>
    line({ event: at % 2 ? "friction" : "retro", ts: "2026-01-01T09:00:00Z" }),
  ).join("");
const aliasAssets = (target: string): Record<string, string> => ({
  "assets.yaml": `preferences:\n  ledger:\n    repo_aliases: {app: ${JSON.stringify(target)}}\n`,
});

type Setup = { home: Record<string, string | Buffer> };
const ledger = (body: string | Buffer, more: Setup["home"] = {}): Setup => ({
  home: { "ledger.jsonl": body, ...more },
});

const handled: [string, string[], Setup][] = [
  // F1: lengths 49, 50, 51, 79, 80, 81, and 120 are answered identically (long ones truncated)
  ["F1 alias target length 49", NOW, ledger(select("PR-1"), aliasAssets("a".repeat(49)))],
  ["F1 alias target length 50", NOW, ledger(select("PR-1"), aliasAssets("a".repeat(50)))],
  ["F1 alias target length 51", NOW, ledger(select("PR-1"), aliasAssets("a".repeat(51)))],
  ["F1 alias target length 79", NOW, ledger(select("PR-1"), aliasAssets("a".repeat(79)))],
  ["F1 alias target length 80", NOW, ledger(select("PR-1"), aliasAssets("a".repeat(80)))],
  ["F1 alias target length 81", NOW, ledger(select("PR-1"), aliasAssets("a".repeat(81)))],
  ["F1 alias target length 120", NOW, ledger(select("PR-1"), aliasAssets("a".repeat(120)))],
  // F2: microsecond time-of-day cutoff excludes rows just past now's time-of-day
  [
    "F2 19 yesterday rows + 1 at 12:00:00.000400Z",
    NOW,
    ledger(daily19() + line({ event: "friction", ts: "2026-01-01T12:00:00.000400Z" })),
  ],
  [
    "F2 19 yesterday rows + 1 at 12:00:00.000001Z",
    NOW,
    ledger(daily19() + line({ event: "friction", ts: "2026-01-01T12:00:00.000001Z" })),
  ],
];

const deferred: [string, string[], Setup][] = [
  // F1: alias target "x/ b" defers cleanly
  ["F1 alias target x/ b", NOW, ledger(select("PR-1"), aliasAssets("x/ b"))],
  // F3: large receipt_ttl_hours (>= 2^33 seconds) defers cleanly
  [
    "F3 receipt_ttl_hours 5000000 near boundary",
    NOW,
    ledger(receipt({ ts: "1455-09-25T20:00:00.000001Z" }), {
      "assets.yaml": "preferences:\n  selection:\n    receipt_ttl_hours: 5000000\n",
    }),
  ],
  [
    "F3 receipt_ttl_hours 4000000",
    NOW,
    ledger(receipt({ ts: "2026-01-02T03:04:05Z" }), {
      "assets.yaml": "preferences:\n  selection:\n    receipt_ttl_hours: 4000000\n",
    }),
  ],
];

const times = (dir: string): string[] =>
  [dir, ...readdirSync(dir, { recursive: true, encoding: "utf8" }).map((name) => join(dir, name))]
    .sort()
    .map((path) => `${path}: ${lstatSync(path, { bigint: true }).mtimeNs}`);

function tree(dir: string): string[] {
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .map((entry) => {
      const path = join(entry.parentPath, entry.name);
      return entry.isFile() ? `${path}: ${readFileSync(path, "base64")}` : path;
    })
    .sort();
}

function check(args: string[], setup: Setup, answers: boolean): void {
  const box = mkdtempSync(join(tmpdir(), "ledger-check-r2-"));
  try {
    const home = join(box, "home");
    const work = join(box, "work");
    mkdirSync(home);
    mkdirSync(work);
    for (const [name, body] of Object.entries(setup.home)) {
      mkdirSync(dirname(join(home, name)), { recursive: true });
      writeFileSync(join(home, name), body);
    }
    holdLockDb(join(home, `ledger.jsonl${LEDGER_LOCK}`)).release();
    const assetsPath = join(home, "assets.yaml");
    const env: Record<string, string> = {
      PATH: process.env.PATH ?? "",
      HOME: home,
      AGENT_ORCHESTRATION_ASSETS: assetsPath,
      LANG: "C.UTF-8",
      ...(process.env.TZ === undefined ? {} : { TZ: process.env.TZ }),
    };
    const before = tree(box);
    const stamps = times(box);
    const actual = runLedgerCommand("ledger-check", args, { cwd: work, assetsPath, env });
    assert.deepEqual(tree(box), before, "the port must never write");
    assert.deepEqual(times(box), stamps, "the port must not touch a file or folder");
    assert.equal(actual.status, answers ? "handled" : "defer", JSON.stringify(actual));
    if (!answers || actual.status !== "handled") return;
    const python = spawnSync("python3", ["-I", "-B", orch.pathname, "ledger-check", ...args], {
      cwd: work,
      env,
      encoding: "utf8",
    });
    assert.deepEqual(
      [actual.exitCode, actual.stdout, actual.stderr],
      [python.status, python.stdout, python.stderr],
    );
    assert.deepEqual(tree(box), before, "the oracle must not write for a handled case");
  } finally {
    rmSync(box, { recursive: true, force: true });
  }
}

for (const [name, args, setup] of handled)
  await test(`ledger-check r2 answers: ${name}`, () => check(args, setup, true));
for (const [name, args, setup] of deferred)
  await test(`ledger-check r2 defers: ${name}`, () => check(args, setup, false));
