// Round 1 review differentials for `ledger-check` (F1-F9): float wrapper, microsecond & strict
// ISO timestamps, raw snapshot repo lookup, snapshot validation edges, printable checks, label
// truncation/dot-leading suspicious repo, float receipt_ttl_hours, and orchestrator null vs omit.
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
const daily = (old: number, fresh: number, extra: Record<string, unknown> = {}): string =>
  [
    ...Array.from({ length: old }, (_, at) =>
      line({ event: at % 2 ? "friction" : "retro", ts: "2026-01-01T09:00:00Z", ...extra }),
    ),
    ...Array.from({ length: fresh }, () => line({ event: "friction", ...extra })),
  ].join("");
const snap = (threads: Record<string, unknown>[], extra: Record<string, unknown> = {}): string =>
  JSON.stringify({ repo: "app", threads, ...extra });

type Setup = { home: Record<string, string | Buffer> };
const ledger = (body: string | Buffer, more: Setup["home"] = {}): Setup => ({
  home: { "ledger.jsonl": body, ...more },
});

const pyFloatReceipt = (): string => {
  const code = `import json; print(json.dumps({"ts":"2026-01-02T03:04:05Z","event":"select-receipt","repo":"app","run_id":"run-py","ref":"PR-1","role":"implementer","complexity":"standard","risk":"low","rubric":None,"rung":"openai:gpt-5@medium","service_tier":"default","candidates":["openai:gpt-5@medium"],"score_breakdown":{"openai:gpt-5@medium":{"capability":0.85,"measured_cost":[1.5e-05]}},"provisional":False}))`;
  const out = spawnSync("python3", ["-I", "-c", code], { encoding: "utf8" });
  assert.equal(out.status, 0, out.stderr);
  return out.stdout;
};

// Answered: raw snapshot identities on alias miss, canonical identities on hit.
// Deferred: unsupported snapshot contents still use the existing guards.
// Never: open the repository spelling as a path or write during snapshot selection.
const repoShapes = [
  ["plain", "app", false],
  ["path without aliases", "/fixture/app", false],
  ["path with alias hit", "/fixture/old", true],
  ["path with alias miss", "/fixture/app", true],
  ["trailing slash", "app/", false],
  ["surrounding whitespace", " app ", false],
  ["padded alias hit", " old ", true],
  ["trailing newline", "app\n", false],
  ["empty", "", false],
  ["non-ASCII", "café", false],
] as const;
const snapshotCases: [string, string[], Setup][] = repoShapes.flatMap(([label, repo, aliases]) =>
  [[], ["--repo", "app"]].map((scope): [string, string[], Setup] => [
    `snapshot ${label}, ${scope.length === 0 ? "all repos" : "scoped"}`,
    [...NOW, ...scope],
    ledger(select("PR-1"), {
      ...(aliases ? { "assets.yaml": "preferences: {ledger: {repo_aliases: {old: app}}}\n" } : {}),
      "plans/p.threads.json": snap(
        [{ id: "t1", ref: "PR-1", role: "implementer", state: "running" }],
        { repo },
      ),
    }),
  ]),
);

const handled: [string, string[], Setup][] = [
  ...snapshotCases,
  // F1: float capability & measured_cost produced by JSON / Python json.dumps
  [
    "F1 float capability 0.85 and measured_cost 1.5e-05",
    NOW,
    ledger(
      receipt({
        score_breakdown: { "openai:gpt-5@medium": { capability: 0.85, measured_cost: [1.5e-5] } },
      }) + binding(),
    ),
  ],
  [
    "F1 Python json.dumps receipt with float capability and measured_cost",
    NOW,
    ledger(pyFloatReceipt() + binding({ run_id: "run-py" })),
  ],
  [
    "F1 bool capability stays invalid",
    NOW,
    ledger(receipt({ score_breakdown: { "openai:gpt-5@medium": { capability: true } } })),
  ],
  [
    "F1 bool in measured_cost stays invalid",
    NOW,
    ledger(
      receipt({
        score_breakdown: { "openai:gpt-5@medium": { capability: 1, measured_cost: [false] } },
      }),
    ),
  ],
  [
    "F1 string float capability stays invalid",
    NOW,
    ledger(receipt({ score_breakdown: { "openai:gpt-5@medium": { capability: "0.85" } } })),
  ],
  // F3: microsecond resolution comparisons
  [
    "F3 binding 0.8ms before receipt is invalid",
    NOW,
    ledger(
      receipt({ ts: "2026-01-02T03:04:05.0009Z" }) + binding({ ts: "2026-01-02T03:04:05.0001Z" }),
    ),
  ],
  [
    "F3 row at now + 0.5ms is excluded from daily count",
    NOW,
    ledger(
      daily(20, 0) +
        Array.from({ length: 15 }, () =>
          line({ event: "friction", ts: "2026-01-02T12:00:00.0005Z" }),
        ).join(""),
    ),
  ],
  // F5: snapshot work_type & ASCII signals
  [
    "F5 snapshot valid work_type and ASCII signals",
    NOW,
    ledger(select("PR-1"), {
      "plans/p.threads.json": snap(
        [{ id: "t1", ref: "PR-1", role: "implementer", state: "running", work_type: "code_fix-1" }],
        { signals: ["sig.1-a_b"] },
      ),
    }),
  ],
  [
    "F5 snapshot invalid work_type with uppercase is unreadable",
    NOW,
    ledger(select("PR-1"), {
      "plans/p.threads.json": snap([
        { id: "t1", ref: "PR-1", role: "implementer", state: "running", work_type: "BadType" },
      ]),
    }),
  ],
  // F6: ASCII non-printable rung (trailing newline)
  [
    "F6 rung with trailing newline is invalid",
    NOW,
    ledger(receipt({ rung: "openai:gpt-5@medium\n" })),
  ],
  // F7: dot-leading alias target excluded from daily drops
  [
    "F7 dot-leading alias target does not add a daily drop",
    NOW,
    ledger(daily(20, 0, { repo: "src" }), {
      "assets.yaml": "preferences:\n  ledger:\n    repo_aliases: {src: .hidden}\n",
    }),
  ],
  // F7: long alias target (>80 chars) truncates with ellipsis to match Python _shown
  [
    "F7 alias target over 80 chars",
    NOW,
    ledger(daily(20, 0, { repo: "src" }), {
      "assets.yaml": `preferences:\n  ledger:\n    repo_aliases: {src: "${"a".repeat(85)}"}\n`,
    }),
  ],
  // Plain repo names longer than 50 chars (non-suspicious and suspicious)
  [
    "plain repo name over 50 chars without complete",
    NOW,
    ledger(select("PR-1", { repo: "a".repeat(64) })),
  ],
  [
    "suspicious plain repo name over 50 chars",
    NOW,
    ledger(select("PR-1", { repo: `${"a".repeat(55)}-deadbeef` })),
  ],
  // F9: orchestrator null complexity/risk matches binding omitting those keys
  [
    "F9 orchestrator null complexity/risk matches omitted keys in binding",
    NOW,
    ledger(
      receipt({ role: "orchestrator", complexity: null, risk: null }) +
        JSON.stringify({
          ts: "2026-01-02T03:04:05Z",
          event: "select",
          repo: "app",
          ref: "PR-1",
          run_id: "run-1",
          worker_run: "turn-1",
          role: "orchestrator",
          rung: "openai:gpt-5@medium",
          service_tier: "default",
          verified: true,
        }) +
        "\n",
    ),
  ],
];

const deferred: [string, string[], Setup][] = [
  // F2: non-strict ISO row timestamps must defer cleanly
  [
    "F2 offset +0000 in 20 yesterday rows",
    NOW,
    ledger(daily(20, 0, { ts: "2026-01-01T09:00:00+0000" })),
  ],
  ["F2 short offset +00", NOW, ledger(select("PR-1", { ts: "2026-01-02T03:04:05+00" }))],
  ["F2 date-only stamp", NOW, ledger(select("PR-1", { ts: "2026-01-02" }))],
  ["F2 no seconds", NOW, ledger(select("PR-1", { ts: "2026-01-02T03:04Z" }))],
  ["F2 basic format", NOW, ledger(select("PR-1", { ts: "20260102T030405Z" }))],
  ["F2 comma fraction", NOW, ledger(select("PR-1", { ts: "2026-01-02T03:04:05,5Z" }))],
  ["F2 T24:00", NOW, ledger(select("PR-1", { ts: "2026-01-02T24:00:00Z" }))],
  ["F2 year below 1000", NOW, ledger(select("PR-1", { ts: "0999-01-02T03:04:05Z" }))],
  // F5: snapshot encoding, non-ASCII signals, NaN, non-string owner_thread
  [
    "F5 snapshot invalid UTF-8",
    NOW,
    ledger(select("PR-1"), { "plans/p.threads.json": Buffer.from([0x7b, 0xff, 0x7d]) }),
  ],
  [
    "F5 snapshot non-ASCII signal",
    NOW,
    ledger(select("PR-1"), { "plans/p.threads.json": snap([], { signals: ["café"] }) }),
  ],
  [
    "F5 snapshot NaN constant",
    NOW,
    ledger(select("PR-1"), { "plans/p.threads.json": '{"repo":"app","threads":[],"x":NaN}' }),
  ],
  [
    "F5 snapshot owner_thread list",
    NOW,
    ledger(select("PR-1"), { "plans/p.threads.json": snap([], { owner_thread: [] }) }),
  ],
  // F6: non-ASCII printable checks defer
  ["F6 rung with NBSP", NOW, ledger(receipt({ rung: "openai:gpt-5@medium\u00a0" }))],
  ["F6 rung with U+0085", NOW, ledger(receipt({ rung: "openai:gpt-5@medium\u0085" }))],
  ["F6 rung with U+200B", NOW, ledger(receipt({ rung: "openai:gpt-5@medium\u200b" }))],
  // F8: float receipt_ttl_hours token defers
  [
    "F8 float receipt_ttl_hours 2.0",
    NOW,
    ledger(select("PR-1"), {
      "assets.yaml": "preferences:\n  selection:\n    receipt_ttl_hours: 2.0\n",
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
  const box = mkdtempSync(join(tmpdir(), "ledger-check-r1-"));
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
  await test(`ledger-check r1 answers: ${name}`, () => check(args, setup, true));
for (const [name, args, setup] of deferred)
  await test(`ledger-check r1 defers: ${name}`, () => check(args, setup, false));
