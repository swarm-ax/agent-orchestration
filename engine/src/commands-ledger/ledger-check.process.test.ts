// Differential parity for the `ledger-check` audit: orch.py and the port read the same files in the
// same time zone. Neither side may change the tree of a handled case.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import {
  chmodSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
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

const provider = (text: string): Setup["home"] => ({
  "assets.yaml": `providers:\n  - id: openai\n    ${text}\n`,
});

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
const snapshot = (threads: Record<string, unknown>[], extra: Record<string, unknown> = {}): string =>
  JSON.stringify({ repo: "app", threads, ...extra });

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
  [
    "a provider limit without a diagnostic",
    [],
    ledger(CLEAN, provider("max_concurrent: 2147483648")),
  ],
  ["rotation switched off", [], ledger(CLEAN.repeat(20_000), prefs("rotate_bytes: 0"))],
  // Python takes no lock when nothing can rotate, so neither side looks inside it.
  [
    "a damaged lock with rotation off",
    [],
    {
      ...ledger(CLEAN, prefs("rotate_bytes: 0")),
      after: (home) => writeLock(home, () => "garbage".repeat(100)),
    },
  ],
  [
    "a damaged lock without a ledger",
    [],
    { home: {}, after: (home) => writeLock(home, () => "garbage".repeat(100)) },
  ],
  ["repo aliases", NOW, ledger(CLEAN, prefs("repo_aliases: {a: b}"))],
  [
    "repo aliases map a suspicious name and pair select/complete",
    NOW,
    ledger(
      select("PR-1", { repo: "wt-x" }) + complete("PR-1", { repo: "app" }),
      prefs("repo_aliases: {wt-x: app}"),
    ),
  ],
  [
    "row stamp with a fraction",
    NOW,
    ledger(select("a", { ts: "2026-01-02T03:04:05.5Z" })),
  ],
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
  [
    "orphan selection receipt past TTL",
    NOW,
    ledger(receipt({ ts: "2026-01-01T11:59:59Z" })),
  ],
  [
    "orphan selection receipt with custom TTL",
    NOW,
    ledger(
      receipt({ ts: "2026-01-02T09:00:00Z" }),
      { "assets.yaml": "preferences:\n  selection:\n    receipt_ttl_hours: 2\n" },
    ),
  ],
  ["invalid selection receipt", NOW, ledger(receipt({ rung: "bad-rung" }))],
  [
    "duplicate selection receipt",
    NOW,
    ledger(receipt() + receipt() + binding() + complete("PR-1")),
  ],
  [
    "worker binding without receipt",
    NOW,
    ledger(binding() + complete("PR-1")),
  ],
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
  ["repair", ["--repair"], ledger(CLEAN)],
  ["migrate", ["--migrate"], ledger(CLEAN)],
  ["repo", ["--repo", "app"], ledger(CLEAN)],
  ["repo-dir", ["--repo-dir", "."], ledger(CLEAN)],
  ["ledger", ["--ledger", "l.jsonl"], ledger(CLEAN)],
  ["naive now", ["--now", "2026-01-02T12:00:00"], ledger(CLEAN)],
  ["no lock yet", [], { ...ledger(CLEAN), lock: false }],
  ["a lock others may read", [], { ...ledger(CLEAN), after: (home) => chmodLock(home, 0o644) }],
  ["a lock its group may read", [], { ...ledger(CLEAN), after: (home) => chmodLock(home, 0o640) }],
  [
    "a linked lock",
    [],
    {
      ...ledger(CLEAN),
      after: (home) => {
        renameSync(lockOf(home), join(home, "real"));
        symlinkSync("real", lockOf(home));
      },
    },
  ],
  [
    "a lock with two names",
    [],
    { ...ledger(CLEAN), after: (home) => linkSync(lockOf(home), join(home, "other")) },
  ],
  [
    "a FIFO as the lock",
    [],
    {
      ...ledger(CLEAN),
      after: (home) => {
        rmSync(lockOf(home));
        assert.equal(spawnSync("mkfifo", ["-m", "600", lockOf(home)]).status, 0);
      },
    },
  ],
  ["an empty lock", [], { ...ledger(CLEAN), after: (home) => writeLock(home, () => "") }],
  ["a lock in WAL mode", [], { ...ledger(CLEAN), after: (home) => sql(home, "journal_mode=WAL") }],
  ["another lock schema", [], { ...ledger(CLEAN), after: (home) => sql(home, "user_version=2") }],
  [
    "a lock with a journal",
    [],
    { ...ledger(CLEAN), after: (home) => writeFileSync(`${lockOf(home)}-journal`, "") },
  ],
  [
    "a lock with WAL files",
    [],
    { ...ledger(CLEAN), after: (home) => writeFileSync(`${lockOf(home)}-wal`, "") },
  ],
  ["due to rotate", [], ledger(CLEAN, prefs("rotate_bytes: 10"))],
  ["split layout", [], ledger(CLEAN, prefs("layout: split"))],
  ["ordered", [], ledger(CLEAN, { "ledger.jsonl.order": "M" })],
  ["usage stream", [], ledger(CLEAN, { "ledger.jsonl.usage.jsonl": "" })],
  ["rollup", [], ledger(CLEAN, { "ledger.jsonl.rollup": "{}" })],
  ["misnamed archive", [], ledger(CLEAN, { "ledger.jsonl.archive-1": "" })],
  ["daily ratio", [], ledger(CLEAN, prefs("daily_min_ratio: 0"))],
  ["daily baseline", [], ledger(CLEAN, prefs("daily_min_baseline_rows: 1"))],
  ["daily zone", [], ledger(CLEAN, prefs("daily_timezone: UTC"))],
  [
    "invalid receipt TTL",
    [],
    ledger(CLEAN, { "assets.yaml": "preferences:\n  selection:\n    receipt_ttl_hours: 0\n" }),
  ],
  ["path as a repository", [], ledger(select("a", { repo: "o/r" }))],
  ["torn line", [], ledger(CLEAN + '{"event":')],
  ["byte order mark", [], ledger("\ufeff" + CLEAN)],
  ["CRLF", [], ledger(CLEAN.replaceAll("\n", "\r\n"))],
  ["lone surrogate", [], ledger(CLEAN + '{"event":"retro","repo":"\\ud800"}\n')],
  ["huge integer", [], ledger(CLEAN + `{"event":"retro","repo":"a","n":${"9".repeat(4301)}}\n`)],
  ["provider warning", [], ledger(CLEAN, provider("tpm_limit: 0"))],
  ["rotation size out of range", [], ledger(CLEAN, prefs("rotate_bytes: 2147483648"))],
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

const chmodLock = (home: string, mode: number): void => chmodSync(lockOf(home), mode);

/** Every path with its modification time: a file made and removed again shows in its folder's. */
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

function check(args: string[], setup: Setup, answers: boolean, refused = false): void {
  const box = mkdtempSync(join(tmpdir(), "ledger check#?%-"));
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
    const stamps = times(box);
    const actual = runLedgerCommand("ledger-check", args, { cwd: work, assetsPath, env });
    assert.deepEqual(tree(box), before, "the port must never write");
    assert.deepEqual(times(box), stamps, "the port must not touch a file or folder");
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

/** Another process trying to become the ledger's writer without waiting. */
function write(path: string): string {
  const code =
    "import sqlite3, sys\n" +
    "sqlite3.connect(sys.argv[1], timeout=0, isolation_level=None).execute('BEGIN IMMEDIATE')";
  const { status, stderr } = spawnSync("python3", ["-I", "-c", code, path], { encoding: "utf8" });
  if (status === 0) return "entered";
  return stderr.includes("database is locked") ? "locked" : stderr;
}

/** Writers of this very process, whose POSIX locks any descriptor of the lock closed here drops. */
const writers: [string, (path: string) => () => void][] = [
  [
    "holdLockDb",
    (path) => {
      const held = holdLockDb(path);
      return () => held.release();
    },
  ],
  [
    "DatabaseSync",
    (path) => {
      const db = new DatabaseSync(path);
      db.exec("BEGIN IMMEDIATE");
      return () => {
        db.exec("ROLLBACK");
        db.close();
      };
    },
  ],
];

/** A ledger with an intact lock; `audit` runs the port on it with `PATH` as given. */
async function inHome(
  run: (home: string, audit: (path?: string) => ReturnType<typeof runLedgerCommand>) => unknown,
): Promise<void> {
  const home = mkdtempSync(join(tmpdir(), "ledger-check-"));
  try {
    writeFileSync(join(home, "ledger.jsonl"), CLEAN);
    holdLockDb(lockOf(home)).release();
    await run(home, (path = process.env.PATH ?? "") =>
      runLedgerCommand("ledger-check", [], {
        cwd: home,
        assetsPath: join(home, "assets.yaml"),
        env: { PATH: path, HOME: home, TZ: process.env.TZ },
      }),
    );
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}
const OK = { status: "handled", exitCode: 0, stdout: "ok: no ledger gaps found\n", stderr: "" };

/** Files the audit opens in this process, each made another name of the writers' lock. */
const aliases: [string, (home: string) => void][] = [
  ["no alias", () => {}],
  ["assets.yaml", (home) => symlinkSync(lockOf(home), join(home, "assets.yaml"))],
  ["AGENTS.md", (home) => symlinkSync(lockOf(home), join(home, "AGENTS.md"))],
  [
    "orchestration.md behind a linked folder",
    (home) => {
      symlinkSync(home, join(home, ".agents"));
      symlinkSync(lockOf(home), join(home, "orchestration.md"));
    },
  ],
];

for (const [name, hold] of writers)
  for (const [alias, link] of aliases)
    await test(`ledger-check keeps the lock of a writer in its own process: ${name}, ${alias}`, () =>
      inHome((home, audit) => {
        link(home);
        const release = hold(lockOf(home));
        try {
          assert.equal(write(lockOf(home)), "locked");
          assert.equal(audit().status, "defer", "Python would wait for the writer");
          assert.equal(write(lockOf(home)), "locked", "the audit must not free the writer's lock");
        } finally {
          release();
        }
        assert.equal(write(lockOf(home)), "entered");
        if (alias === "no alias") assert.deepEqual(audit(), OK);
      }));

await test("ledger-check defers while another process holds the lock", () =>
  inHome(async (home, audit) => {
    const code =
      "import sqlite3, sys\n" +
      "db = sqlite3.connect(sys.argv[1], timeout=0, isolation_level=None)\n" +
      "db.execute('BEGIN IMMEDIATE')\n" +
      "print('held', flush=True)\n" +
      "sys.stdin.read()";
    const holder = spawn("python3", ["-I", "-c", code, lockOf(home)], {
      stdio: ["pipe", "pipe", "inherit"],
    });
    const closed = new Promise((done) => holder.once("close", done));
    try {
      await new Promise((done) => holder.stdout.once("data", done));
      assert.equal(audit().status, "defer");
      assert.equal(write(lockOf(home)), "locked");
      // With rotation off Python takes no lock, so a busy one changes nothing.
      writeFileSync(join(home, "assets.yaml"), prefs("rotate_bytes: 0")["assets.yaml"] ?? "");
      assert.deepEqual(audit(), OK);
      rmSync(join(home, "assets.yaml"));
    } finally {
      holder.stdin.end();
      await closed;
    }
    assert.deepEqual(audit(), OK);
  }));

await test("ledger-check needs no Python on PATH", () =>
  inHome((home, audit) => {
    assert.deepEqual(audit(""), OK);
    assert.deepEqual(audit(home), OK);
  }));

await test("ledger-check defers in a binary that is not Node", () =>
  inHome((_home, audit) => {
    const [node = ""] = process.argv;
    process.argv[0] = "scriptc"; // what the native binary reports
    try {
      assert.equal(audit().status, "defer");
    } finally {
      process.argv[0] = node;
    }
  }));

await test("ledger-check copies no list per repeated warning", () =>
  inHome((home, audit) => {
    const rows = 10_000;
    const row = line({ event: "retro", repo: "unknown" });
    writeFileSync(join(home, "ledger.jsonl"), row.repeat(rows));
    // Every spread and `for`-`of` of an array goes through its iterator, so this counts the copying.
    const iterate = Array.prototype[Symbol.iterator];
    let steps = 0;
    Array.prototype[Symbol.iterator] = function counted(this: unknown[]) {
      steps += this.length;
      return iterate.call(this);
    };
    let result;
    try {
      result = audit();
    } finally {
      Array.prototype[Symbol.iterator] = iterate;
    }
    assert.ok(
      result.status === "handled" && result.stdout.startsWith(`ledger: ${rows} row(s) with`),
      JSON.stringify(result),
    );
    assert.ok(steps < 100 * rows, `${steps} elements iterated for ${rows} rows`);
  }));
