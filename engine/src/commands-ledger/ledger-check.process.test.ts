// Differential parity for the `ledger-check` audit: orch.py and the port read the same files in the
// same time zone. Neither side may change the tree of a handled case.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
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
const GAPS = [
  select("PR-1"),
  "\n",
  "[1]\n",
  select("PR-1", { model: "again" }),
  complete("PR-1"),
  select("PR-1", { role: "reviewer" }),
  select("./dir/PR 7 ñ", { role: "nobody" }),
  select(null),
  select("  "),
  complete("PR-9", { select_missing: true, role: "unknown" }),
  complete(null, { select_missing: true }),
  complete("PR-10"),
  select("PR-2", { repo: "unknown" }),
  select("PR-3", { repo: "wt-x" }),
  line({ event: "friction", repo: "T3-0123abcd", note: "n" }),
  line({ event: "friction", repo: 5, note: "n" }),
  select("PR-4", { repo: undefined }),
  line({ event: "gate", repo: "unknown" }),
  line({ event: "usage", repo: null, ts: 5 }),
].join("");
/** Yesterday's rows, half of them friction, then `fresh` rows of today, all before the cutoff. */
const daily = (old: number, fresh: number, extra: Record<string, unknown> = {}): string =>
  [
    ...Array.from({ length: old }, (_, at) =>
      line({ event: at % 2 ? "friction" : "retro", ts: "2026-01-01T09:00:00Z", ...extra }),
    ),
    ...Array.from({ length: fresh }, () => line({ event: "friction", ...extra })),
  ].join("");

type Setup = {
  home: Record<string, string | Buffer>;
  /** `false` leaves out the writers' lock, which Python's audit would create. */
  lock?: false;
  after?: (home: string) => void;
};
const ledger = (body: string | Buffer, more: Setup["home"] = {}): Setup => ({
  home: { "ledger.jsonl": body, ...more },
});
const prefs = (text: string): Setup["home"] => ({
  "assets.yaml": `preferences:\n  ledger:\n    ${text}\n`,
});

const handled: [string, string[], Setup][] = [
  ["clean", [], ledger(CLEAN)],
  ["clean without a flag", [], ledger(CLEAN, { "assets.yaml": "providers: []\n" })],
  ["empty ledger", [], ledger("")],
  ["absent ledger", [], { home: {} }],
  ["gaps", NOW, ledger(GAPS)],
  ["every gap", [...NOW, "--full"], ledger(GAPS)],
  ["gaps with the wall clock", [], ledger(GAPS)],
  ["a daily drop", NOW, ledger(daily(40, 3))],
  ["a daily drop below the baseline", NOW, ledger(daily(19, 0))],
  ["a daily count at the ratio", NOW, ledger(daily(40, 20))],
  ["daily drops of two repositories", NOW, ledger(daily(44, 1) + daily(50, 2, { repo: "zed" }))],
  ["a daily drop of a suspicious repository", NOW, ledger(daily(44, 1, { repo: "wt" }))],
  ["a cutoff before every row", ["--now", "2026-01-02T01:00:00+05:30"], ledger(daily(40, 0))],
  [
    "daily drops of twelve repositories",
    NOW,
    ledger(Array.from({ length: 12 }, (_, at) => daily(40, 0, { repo: `r${at}` })).join("")),
  ],
  [
    "a select closed in the next segment",
    NOW,
    {
      home: {
        [`${ARCHIVE}2`]: complete("PR-1") + select("PR-2"),
        [`${ARCHIVE}1`]: "\n" + select("PR-1").trimEnd(),
        "ledger.jsonl": select("PR-3"),
      },
    },
  ],
  ["repositories spelled like unknown", NOW, ledger(daily(44, 1, { repo: "UNKNOWN" }))],
  ["a repository named UNKNOWN", [], ledger(line({ event: "retro", repo: "UNKNOWN" }))],
  ["a repository named unknown", [], ledger(line({ event: "retro", repo: "unknown" }))],
  ["plans without snapshots", [], ledger(CLEAN, { "plans/p.md": "x" })],
  ["under a custom rotation size", [], ledger(CLEAN, prefs("rotate_bytes: 1000"))],
  ["rotation switched off", [], ledger(CLEAN.repeat(20_000), prefs("rotate_bytes: 0"))],
];

const deferred: [string, string[], Setup][] = [
  ["repair", ["--repair"], ledger(CLEAN)],
  ["migrate", ["--migrate"], ledger(CLEAN)],
  ["repo", ["--repo", "app"], ledger(CLEAN)],
  ["repo-dir", ["--repo-dir", "."], ledger(CLEAN)],
  ["ledger", ["--ledger", "l.jsonl"], ledger(CLEAN)],
  ["naive now", ["--now", "2026-01-02T12:00:00"], ledger(CLEAN)],
  ["no lock yet", [], { ...ledger(CLEAN), lock: false }],
  ["a lock others may read", [], { ...ledger(CLEAN), after: (home) => chmodLock(home, 0o644) }],
  ["an empty lock", [], { ...ledger(CLEAN), after: (home) => writeLock(home, () => "") }],
  ["a lock in WAL mode", [], { ...ledger(CLEAN), after: (home) => sql(home, "journal_mode=WAL") }],
  ["another lock schema", [], { ...ledger(CLEAN), after: (home) => sql(home, "user_version=2") }],
  [
    "a lock with a journal",
    [],
    { ...ledger(CLEAN), after: (home) => writeFileSync(`${lockOf(home)}-journal`, "") },
  ],
  ["due to rotate", [], ledger(CLEAN, prefs("rotate_bytes: 10"))],
  ["split layout", [], ledger(CLEAN, prefs("layout: split"))],
  ["ordered", [], ledger(CLEAN, { "ledger.jsonl.order": "M" })],
  ["usage stream", [], ledger(CLEAN, { "ledger.jsonl.usage.jsonl": "" })],
  ["rollup", [], ledger(CLEAN, { "ledger.jsonl.rollup": "{}" })],
  ["misnamed archive", [], ledger(CLEAN, { "ledger.jsonl.archive-1": "" })],
  ["thread snapshot", [], ledger(CLEAN, { "plans/p.threads.json": "{}" })],
  ["daily ratio", [], ledger(CLEAN, prefs("daily_min_ratio: 0"))],
  ["daily baseline", [], ledger(CLEAN, prefs("daily_min_baseline_rows: 1"))],
  ["daily zone", [], ledger(CLEAN, prefs("daily_timezone: UTC"))],
  ["repo aliases", [], ledger(CLEAN, prefs("repo_aliases: {a: b}"))],
  ["selection receipt", [], ledger(CLEAN + line({ event: "select-receipt" }))],
  ["worker binding", [], ledger(select("a", { worker_run: "w" }))],
  ["path as a repository", [], ledger(select("a", { repo: "o/r" }))],
  ["row stamp with a fraction", [], ledger(select("a", { ts: "2026-01-02T03:04:05.5Z" }))],
  ["torn line", [], ledger(CLEAN + '{"event":')],
  ["invalid UTF-8", [], ledger(Buffer.from([0x7b, 0xff, 0x7d, 0x0a]))],
  [
    "linked ledger",
    [],
    { home: { real: CLEAN }, after: (home) => symlinkSync("real", join(home, "ledger.jsonl")) },
  ],
];

const lockOf = (home: string): string => join(home, `ledger.jsonl${LEDGER_LOCK}`);
const writeLock = (home: string, body: (intact: Buffer) => string | Buffer): void =>
  writeFileSync(lockOf(home), body(readFileSync(lockOf(home))));
function sql(home: string, pragma: string): void {
  const db = new DatabaseSync(lockOf(home));
  db.exec(`PRAGMA ${pragma}`);
  db.close();
}
/** Locks Python refuses: it exits 1, where an audit that ignored them would answer 0. */
const damaged: [string, (intact: Buffer) => string | Buffer][] = [
  ["garbage", () => "garbage".repeat(100)],
  ["a valid header over damaged pages", (intact) => intact.fill(0xff, 100)],
  ["a damaged table page", (intact) => intact.fill(0xff, 4096)],
  ["a truncated file", (intact) => intact.subarray(0, 4096)],
];

const chmodLock = (home: string, mode: number): void =>
  chmodSync(join(home, `ledger.jsonl${LEDGER_LOCK}`), mode);

function tree(dir: string): string[] {
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .map((entry) => {
      const path = join(entry.parentPath, entry.name);
      return entry.isFile() ? `${path}: ${readFileSync(path, "base64")}` : path;
    })
    .sort();
}

function check(args: string[], setup: Setup, answers: boolean, refused = false): void {
  const box = mkdtempSync(join(tmpdir(), "ledger-check-"));
  try {
    const home = join(box, "home");
    const work = join(box, "work");
    mkdirSync(home);
    mkdirSync(work);
    for (const [name, body] of Object.entries(setup.home)) {
      mkdirSync(dirname(join(home, name)), { recursive: true });
      writeFileSync(join(home, name), body);
    }
    if (setup.lock !== false) holdLockDb(join(home, `ledger.jsonl${LEDGER_LOCK}`)).release();
    setup.after?.(home);
    const assetsPath = join(home, "assets.yaml");
    const env: Record<string, string> = {
      PATH: process.env.PATH ?? "",
      HOME: home,
      AGENT_ORCHESTRATION_ASSETS: assetsPath,
      LANG: "C.UTF-8",
      ...(process.env.TZ === undefined ? {} : { TZ: process.env.TZ }),
    };
    const before = tree(box);
    const actual = runLedgerCommand("ledger-check", args, { cwd: work, assetsPath, env });
    assert.deepEqual(tree(box), before, "the port must never write");
    assert.equal(actual.status, answers ? "handled" : "defer", JSON.stringify(actual));
    if (!answers && !refused) return;
    const python = spawnSync("python3", ["-I", "-B", orch.pathname, "ledger-check", ...args], {
      cwd: work,
      env,
      encoding: "utf8",
    });
    if (refused) {
      assert.equal(python.status, 1, python.stdout);
      assert.ok(python.stdout.includes("restore ledger access"), python.stdout);
    }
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
  await test(`ledger-check answers: ${name}`, () => check(args, setup, true));
for (const [name, args, setup] of deferred)
  await test(`ledger-check defers: ${name}`, () => check(args, setup, false));
for (const [name, body] of damaged)
  await test(`ledger-check defers what Python refuses: ${name}`, () =>
    check([], { ...ledger(CLEAN), after: (home) => writeLock(home, body) }, false, true));
