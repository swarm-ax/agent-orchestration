// Differential parity for `ledger-check` real-host paths: repo aliases, fractional/naive row
// timestamps, selection receipts/bindings across rotated archives, and thread snapshots.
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
const ARCHIVE = "ledger.jsonl.archive-000000000000000";

const line = (row: Record<string, unknown>): string =>
  JSON.stringify({ ts: "2026-01-02T03:04:05Z", event: "select", repo: "app", ...row }) + "\n";
const select = (ref: unknown, extra: Record<string, unknown> = {}): string =>
  line({ ref, ...extra });
const complete = (ref: unknown, extra: Record<string, unknown> = {}): string =>
  line({ event: "complete", ref, outcome: "ok", ...extra });
const CLEAN = select("PR-1") + complete("PR-1");
const daily = (old: number, fresh: number, extra: Record<string, unknown> = {}): string =>
  [
    ...Array.from({ length: old }, (_, at) =>
      line({ event: at % 2 ? "friction" : "retro", ts: "2026-01-01T09:00:00Z", ...extra }),
    ),
    ...Array.from({ length: fresh }, () => line({ event: "friction", ...extra })),
  ].join("");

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
    score_breakdown: { "openai:gpt-5@medium": { capability: 1.0 } },
    provisional: false,
    ...extra,
  });
const binding = (extra: Record<string, unknown> = {}): string =>
  select("PR-1", {
    run_id: "run-1",
    worker_run: "turn-1",
    role: "implementer",
    complexity: "standard",
    risk: "low",
    rung: "openai:gpt-5@medium",
    service_tier: "default",
    verified: true,
    ...extra,
  });
const snapshot = (
  threads: Record<string, unknown>[],
  extra: Record<string, unknown> = {},
): string => JSON.stringify({ repo: "app", threads, ...extra });

type Setup = { home: Record<string, string | Buffer> };
const ledger = (body: string | Buffer, more: Setup["home"] = {}): Setup => ({
  home: { "ledger.jsonl": body, ...more },
});
const prefs = (text: string): Setup["home"] => ({
  "assets.yaml": `preferences:\n  ledger:\n    ${text}\n`,
});

const handled: [string, string[], Setup][] = [
  ["repo aliases", NOW, ledger(CLEAN, prefs("repo_aliases: {a: b}"))],
  [
    "repo aliases map a suspicious name and pair select/complete",
    NOW,
    ledger(
      select("PR-1", { repo: "wt-x" }) + complete("PR-1", { repo: "app" }),
      prefs("repo_aliases: {wt-x: app}"),
    ),
  ],
  ["row stamp with a fraction", NOW, ledger(select("a", { ts: "2026-01-02T03:04:05.5Z" }))],
  [
    "row stamp with microseconds and naive UTC",
    NOW,
    ledger(
      daily(20, 0, { ts: "2026-01-01T09:00:00.123456Z" }) +
        select("PR-1", { ts: "2026-01-02T03:04:05" }),
    ),
  ],
  [
    "valid selection receipt and worker binding",
    NOW,
    ledger(receipt() + binding() + complete("PR-1")),
  ],
  [
    "selection receipt spanning rotated archives",
    NOW,
    {
      home: {
        [`${ARCHIVE}1`]: receipt(),
        [`${ARCHIVE}2`]: binding(),
        "ledger.jsonl": complete("PR-1"),
      },
    },
  ],
  [
    "selection receipt within TTL is not orphaned",
    NOW,
    ledger(receipt({ ts: "2026-01-02T05:00:00Z" })),
  ],
  ["orphan selection receipt past TTL", NOW, ledger(receipt({ ts: "2026-01-01T11:59:59Z" }))],
  [
    "orphan selection receipt with custom TTL",
    NOW,
    ledger(receipt({ ts: "2026-01-02T09:00:00Z" }), {
      "assets.yaml": "preferences:\n  selection:\n    receipt_ttl_hours: 2\n",
    }),
  ],
  ["invalid selection receipt", NOW, ledger(receipt({ rung: "bad-rung" }))],
  [
    "duplicate selection receipt",
    NOW,
    ledger(receipt() + receipt() + binding() + complete("PR-1")),
  ],
  ["worker binding without receipt", NOW, ledger(binding() + complete("PR-1"))],
  [
    "duplicate worker binding",
    NOW,
    ledger(receipt() + binding() + binding({ worker_run: "turn-2" }) + complete("PR-1")),
  ],
  [
    "selection receipt with mismatched binding",
    NOW,
    ledger(receipt() + binding({ role: "reviewer" })),
  ],
  [
    "thread snapshot suppresses orphaned open select",
    NOW,
    ledger(select("PR-1"), {
      "plans/p.threads.json": snapshot([
        { id: "t1", ref: "PR-1", role: "implementer", state: "running" },
      ]),
    }),
  ],
  [
    "thread snapshot flags delegation without select",
    NOW,
    ledger(CLEAN, {
      "plans/p.threads.json": snapshot([
        { id: "t1", ref: "PR-2", role: "implementer", state: "running" },
      ]),
    }),
  ],
  [
    "thread snapshot flags unreadable JSON",
    NOW,
    ledger(CLEAN, { "plans/p.threads.json": "{not json" }),
  ],
  [
    "thread snapshot closed thread does not suppress open select",
    NOW,
    ledger(select("PR-1"), {
      "plans/p.threads.json": snapshot([
        { id: "t1", ref: "PR-1", role: "implementer", state: "done" },
      ]),
    }),
  ],
  [
    "thread snapshot invalid schema is reported unreadable",
    NOW,
    ledger(CLEAN, { "plans/p.threads.json": "{}" }),
  ],
];

const deferred: [string, string[], Setup][] = [
  [
    "invalid receipt TTL",
    [],
    ledger(CLEAN, { "assets.yaml": "preferences:\n  selection:\n    receipt_ttl_hours: 0\n" }),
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
  const box = mkdtempSync(join(tmpdir(), "ledger-check-real-"));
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
    if (!answers) return;
    const python = spawnSync("python3", ["-I", "-B", orch.pathname, "ledger-check", ...args], {
      cwd: work,
      env,
      encoding: "utf8",
    });
    if (actual.status !== "handled") return;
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
  await test(`ledger-check real-host answers: ${name}`, () => check(args, setup, true));
for (const [name, args, setup] of deferred)
  await test(`ledger-check real-host defers: ${name}`, () => check(args, setup, false));
