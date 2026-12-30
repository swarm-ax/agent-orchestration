// PR #2036 round 1 differentials: F1 linear 4300-digit guard (no quadratic hang) and F2 pinning
// the 11 mutant-survival cases across audit-snapshots.ts, audit-receipts.ts, and audit.ts.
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
import { assertNativeRefusal } from "./report-refusal-harness.test.ts";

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
const snap = (threads: Record<string, unknown>[], extra: Record<string, unknown> = {}): string =>
  JSON.stringify({ repo: "app", threads, ...extra });

type Setup = { home: Record<string, string | Buffer>; maxMs?: number };
const ledger = (body: string, more: Setup["home"] = {}, maxMs?: number): Setup => ({
  home: { "ledger.jsonl": body, ...more },
  ...(maxMs === undefined ? {} : { maxMs }),
});

const many4300 = (): string => {
  const nines = "9".repeat(4300);
  const runs = Array.from({ length: 465 }, () => nines).join(",");
  return `{"repo":"app","threads":[{"id":"t1","ref":"PR-1","role":"implementer","state":"running"}],"n":[${runs}]}`;
};
const orphans = (count: number): string =>
  Array.from({ length: count }, (_, i) =>
    receipt({ run_id: `r-${i}`, ts: "2026-01-01T11:00:00Z" }),
  ).join("");

const handled: [string, string[], Setup][] = [
  // F1: 2 MB snapshot with 465 runs of exactly 4300 digits must finish fast and match Python
  [
    "F1 2MB snapshot with 465 runs of 4300 digits finishes fast",
    NOW,
    ledger(select("PR-1"), { "plans/p.threads.json": many4300() }, 3000),
  ],
  // F2 snapshot pins
  [
    "F2 snap :39 invalid thread role is unreadable",
    NOW,
    ledger(select("PR-1"), {
      "plans/p.threads.json": snap([{ id: "t1", ref: "PR-1", role: "nobody", state: "running" }]),
    }),
  ],
  [
    "F2 snap :130 waiting open state suppresses orphan select",
    NOW,
    ledger(select("PR-1"), {
      "plans/p.threads.json": snap([
        { id: "t1", ref: "PR-1", role: "implementer", state: "waiting" },
      ]),
    }),
  ],
  [
    "F2 snap :131 queued thread without select is exempt",
    NOW,
    ledger(select("PR-1"), {
      "plans/p.threads.json": snap([
        { id: "t1", ref: "PR-1", role: "implementer", state: "running" },
        { id: "t2", ref: "PR-2", role: "implementer", state: "queued" },
      ]),
    }),
  ],
  [
    "F2 snap :27 plan label length 50 is handled",
    NOW,
    ledger(select("PR-1"), {
      [`plans/${"p".repeat(50)}.threads.json`]: snap([
        { id: "t1", ref: "PR-1", role: "implementer", state: "running" },
      ]),
    }),
  ],
  [
    "F2 snap :22 dot-leading snapshot repo is unreadable",
    NOW,
    ledger(select("PR-1"), {
      "plans/p.threads.json": snap(
        [{ id: "t1", ref: "PR-1", role: "implementer", state: "running" }],
        { repo: ".hidden" },
      ),
    }),
  ],
  [
    "F2 snap :126 alias lookup on snapshot repo suppresses open select",
    NOW,
    ledger(select("PR-1", { repo: "app" }), {
      "assets.yaml": "preferences:\n  ledger:\n    repo_aliases: {src: app}\n",
      "plans/p.threads.json": snap(
        [{ id: "t1", ref: "PR-1", role: "implementer", state: "running" }],
        { repo: "src" },
      ),
    }),
  ],
  // F2 receipt pins
  [
    "F2 receipt :158 exactly TTL old is an orphan",
    NOW,
    ledger(receipt({ ts: "2026-01-01T12:00:00Z" })),
  ],
  [
    "F2 receipt :158 one microsecond inside TTL is not an orphan",
    NOW,
    ledger(receipt({ ts: "2026-01-01T12:00:00.000001Z" })),
  ],
  [
    "F2 receipt :156 future-dated receipt is stale",
    NOW,
    ledger(receipt({ ts: "2026-01-02T13:00:00Z" })),
  ],
  [
    "F2 receipt :54 short fractions padded on the right",
    NOW,
    ledger(receipt({ ts: "2026-01-02T03:04:05.05Z" }) + binding({ ts: "2026-01-02T03:04:05.5Z" })),
  ],
  [
    "F2 receipt :71 four percent-decode rounds reject %25252521",
    NOW,
    ledger(receipt({ run_id: "%25252521" })),
  ],
  [
    "F2 receipt :71 fifth percent-decode round is not decoded",
    NOW,
    ledger(receipt({ run_id: "%2525252521" })),
  ],
  // F2 audit cap pin
  ["F2 audit :222 10 orphan receipts show no ellipsis", NOW, ledger(orphans(10))],
  ["F2 audit :222 11 orphan receipts cap at 10", NOW, ledger(orphans(11))],
];

const deferred: [string, string[], Setup][] = [
  [
    "F1 4301-digit integer defers",
    NOW,
    ledger(select("PR-1"), {
      "plans/p.threads.json": `{"repo":"app","threads":[],"n":${"9".repeat(4301)}}`,
    }),
  ],
  [
    "F2 snap :27 plan label length 51 defers",
    NOW,
    ledger(select("PR-1"), {
      [`plans/${"p".repeat(51)}.threads.json`]: snap([
        { id: "t1", ref: "PR-1", role: "implementer", state: "running" },
      ]),
    }),
  ],
];

const times = (dir: string): string[] =>
  [dir, ...readdirSync(dir, { recursive: true, encoding: "utf8" }).map((name) => join(dir, name))]
    .map((path) => `${path}: ${lstatSync(path, { bigint: true }).mtimeNs}`)
    .sort();

function tree(dir: string): string[] {
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .map((entry) => {
      const path = join(entry.parentPath, entry.name);
      return entry.isFile() ? `${path}: ${readFileSync(path, "base64")}` : path;
    })
    .sort();
}

function check(args: string[], setup: Setup, answers: boolean, refuses = false): void {
  const box = mkdtempSync(join(tmpdir(), "ledger-check-2036-r1-"));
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
    const start = performance.now();
    const actual = runLedgerCommand("ledger-check", args, { cwd: work, assetsPath, env });
    const elapsed = performance.now() - start;
    if (setup.maxMs !== undefined) {
      // timing-exception: no-wall-clock-assertions #2036 Guard against quadratic parsing of oversized integers.
      assert.ok(elapsed < setup.maxMs, `took ${elapsed.toFixed(0)}ms (limit ${setup.maxMs}ms)`);
    }
    assert.deepEqual(tree(box), before, "the port must never write");
    assert.deepEqual(times(box), stamps, "the port must not touch a file or folder");
    if (refuses) assertNativeRefusal(actual);
    else assert.equal(actual.status, answers ? "handled" : "defer", JSON.stringify(actual));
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
  await test(`ledger-check 2036-r1 answers: ${name}`, () => check(args, setup, true));
for (const [name, args, setup] of deferred) {
  const refuses = ["F1 4301-digit integer defers"].includes(name);
  await test(`ledger-check 2036-r1 ${refuses ? "refuses" : "defers"}: ${name}`, () =>
    check(args, setup, false, refuses));
}
