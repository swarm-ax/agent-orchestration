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
import { migrateLedger, runLedgerCheck, runLedgerCommand } from "./entry.ts";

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
  stdoutIncludes?: string;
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

const handled: [string, string[], Setup][] = [
  ["CRLF", [], ledger(CLEAN.replaceAll("\n", "\r\n"))],
  ["clean", [], ledger(CLEAN)],
  ["clean without a flag", [], ledger(CLEAN, { "assets.yaml": "providers: []\n" })],
  ["empty ledger", [], ledger("")],
  ["absent ledger", [], { home: {} }],
  ["gaps", NOW, ledger(GAPS)],
  ["every gap", [...NOW, "--full"], ledger(GAPS)],
  ["repo", ["--repo", "app"], ledger(CLEAN)],
  ["repo alias", ["--repo", "old-app"], ledger(CLEAN, prefs("repo_aliases: {old-app: app}"))],
  [
    "repo filters other repo gaps and receipts",
    ["--repo", "app", ...NOW],
    ledger(
      select("PR-1", { repo: "app" }) +
        complete("PR-1", { repo: "app" }) +
        select("PR-2", { repo: "other" }) +
        select("PR-3", { repo: "wt-x" }) +
        select("PR-4", { repo: "wt-app" }),
      prefs("repo_aliases: {wt-app: app}"),
    ),
  ],
  [
    "repo skips unreadable thread snapshot",
    ["--repo", "app", ...NOW],
    ledger(CLEAN, { "plans/p.threads.json": "{not json" }),
  ],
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
];

const deferred: [string, string[], Setup][] = [
  ["repair", ["--repair"], ledger(CLEAN)],
  ["repo-dir", ["--repo-dir", "."], ledger(CLEAN)],
  ["ledger", ["--ledger", "l.jsonl"], ledger(CLEAN)],
  ["naive now", ["--now", "2026-01-02T12:00:00"], ledger(CLEAN)],
  ["repo path needs Python", ["--repo", "org/app"], ledger(CLEAN)],
  ["repo path without ledger defers", ["--repo", "org/app"], { home: {}, lock: false }],
  ["repo without ledger defers", ["--repo", "orchard"], { home: {}, lock: false }],
  [
    "no lock yet with torn line defers without writing",
    [],
    { ...ledger('{"event":'), lock: false },
  ],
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
  [
    "due to rotate without lock yet leaves no lock",
    [],
    { ...ledger(CLEAN, prefs("rotate_bytes: 10")), lock: false },
  ],
  ["split layout", [], ledger(CLEAN, prefs("layout: split"))],
  ["ordered", [], ledger(CLEAN, { "ledger.jsonl.order": "M" })],
  ["usage stream", [], ledger(CLEAN, { "ledger.jsonl.usage.jsonl": "" })],
  ["rollup", [], ledger(CLEAN, { "ledger.jsonl.rollup": "{}" })],
  ["misnamed archive", [], ledger(CLEAN, { "ledger.jsonl.archive-1": "" })],
  ["daily ratio", [], ledger(CLEAN, prefs("daily_min_ratio: 0"))],
  ["daily baseline", [], ledger(CLEAN, prefs("daily_min_baseline_rows: 1"))],
  ["daily zone", [], ledger(CLEAN, prefs("daily_timezone: UTC"))],
  ["path as a repository", [], ledger(select("a", { repo: "o/r" }))],
  ["torn line", [], ledger(CLEAN + '{"event":')],
  ["byte order mark", [], ledger("\ufeff" + CLEAN)],
  ["bare CR", [], ledger(CLEAN.replaceAll("\n", "\r"))],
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
    if (setup.lock !== false || !answers) {
      assert.deepEqual(tree(box), before, "the port must never write");
      assert.deepEqual(times(box), stamps, "the port must not touch a file or folder");
    } else {
      const lock = lockOf(home);
      const lockEntry = `${lock}: ${readFileSync(lock, "base64")}`;
      assert.deepEqual(tree(box), [...before, lockEntry].sort());
    }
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
    if (setup.stdoutIncludes !== undefined)
      assert.ok(actual.stdout.includes(setup.stdoutIncludes), actual.stdout);
    assert.deepEqual(
      [actual.exitCode, actual.stdout, actual.stderr],
      [python.status, python.stdout, python.stderr],
    );
    if (setup.lock !== false)
      assert.deepEqual(tree(box), before, "the oracle must not write for a handled case");
  } finally {
    rmSync(box, { recursive: true, force: true });
  }
}

await test("ledger-check answers without a lock yet and creates only the lock db", () => {
  check([], { ...ledger(CLEAN), lock: false }, true);
});
for (const args of [[], ["--repo", "orchard"]]) {
  await test(`${["ledger-check", ...args].join(" ")} reports an invalid snapshot schema`, () => {
    check(
      [...args, ...NOW],
      {
        ...ledger(CLEAN, { "plans/p.threads.json": '{"repo":"orchard","threads":null}' }),
        stdoutIncludes: "1 unreadable thread snapshot(s)",
      },
      true,
    );
  });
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

/** A ledger with an optional intact lock; `audit` runs the port with `PATH` as given. */
async function inHome(
  run: (home: string, audit: (path?: string) => ReturnType<typeof runLedgerCommand>) => unknown,
  withLock = true,
): Promise<void> {
  const home = mkdtempSync(join(tmpdir(), "ledger-check-"));
  try {
    writeFileSync(join(home, "ledger.jsonl"), CLEAN);
    if (withLock) holdLockDb(lockOf(home)).release();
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

await test("ledger-check keeps the newly acquired lock if the ledger is replaced above the limit", (t) =>
  inHome((home, audit) => {
    const lock = lockOf(home);
    const replacement = join(home, "replacement");
    writeFileSync(join(home, "assets.yaml"), prefs("rotate_bytes: 1000")["assets.yaml"] ?? "");
    writeFileSync(replacement, CLEAN.repeat(20));
    const exec = Object.getOwnPropertyDescriptor(DatabaseSync.prototype, "exec")
      ?.value as DatabaseSync["exec"];
    let originalInode: bigint | undefined;
    const hook = t.mock.method(
      DatabaseSync.prototype,
      "exec",
      function (this: DatabaseSync, statement: string) {
        exec.call(this, statement);
        if (statement === "BEGIN IMMEDIATE") {
          originalInode = lstatSync(lock, { bigint: true }).ino;
          renameSync(replacement, join(home, "ledger.jsonl"));
        }
      },
    );
    try {
      assert.deepEqual(audit(), { status: "defer", reason: "ledger needs rotation" });
    } finally {
      hook.mock.restore();
    }
    assert.notEqual(originalInode, undefined);
    assert.equal(lstatSync(lock, { bigint: true }).ino, originalInode);
    assert.equal(write(lock), "entered");
  }, false));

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

// --- Batch 8B: `ledger-check --migrate` parity and safety guards ---

const ALIAS_PREFS = prefs("repo_aliases: {old-app: app}");

function withMigrateHome(
  setup: {
    home: Record<string, string | Buffer>;
    lock?: false;
    after?: (home: string) => void;
  },
  fn: (home: string, assetsPath: string, env: Record<string, string>) => void,
): void {
  const box = mkdtempSync(join(tmpdir(), "ledger-migrate-"));
  try {
    const home = join(box, "home");
    mkdirSync(home);
    for (const [name, body] of Object.entries(setup.home)) {
      mkdirSync(dirname(join(home, name)), { recursive: true });
      writeFileSync(join(home, name), body);
    }
    if (setup.lock !== false) holdLockDb(lockOf(home)).release();
    setup.after?.(home);
    const assetsPath = join(home, "assets.yaml");
    const env: Record<string, string> = {
      PATH: process.env.PATH ?? "",
      HOME: home,
      AGENT_ORCHESTRATION_ASSETS: assetsPath,
      LANG: "C.UTF-8",
      ...(process.env.TZ === undefined ? {} : { TZ: process.env.TZ }),
    };
    fn(home, assetsPath, env);
  } finally {
    // Restore permissions so cleanup succeeds on 0555 tests.
    try {
      chmodSync(join(box, "home"), 0o755);
    } catch {
      // ignore if already gone
    }
    rmSync(box, { recursive: true, force: true });
  }
}

await test("ledger-check --migrate matches Python on clean ledger", () => {
  check(["--migrate"], ledger(CLEAN), true);
});

await test("ledger-check --migrate rewrites alias and matches Python byte-for-byte", () => {
  const input = select("PR-1", { repo: "old-app" }) + complete("PR-1", { repo: "old-app" });
  const expected = select("PR-1", { repo: "app" }) + complete("PR-1", { repo: "app" });
  withMigrateHome(ledger(input, ALIAS_PREFS), (home, assetsPath, env) => {
    const actual = runLedgerCheck(["--migrate", ...NOW], { cwd: home, assetsPath, env });
    assert.equal(actual.status, "handled");
    assert.equal(actual.exitCode, 0);
    assert.equal(readFileSync(join(home, "ledger.jsonl"), "utf8"), expected);
    withMigrateHome(ledger(input, ALIAS_PREFS), (pyHome, pyAssets, pyEnv) => {
      const py = spawnSync(
        "python3",
        ["-I", "-B", orch.pathname, "ledger-check", "--migrate", ...NOW],
        { cwd: pyHome, env: { ...pyEnv, AGENT_ORCHESTRATION_ASSETS: pyAssets }, encoding: "utf8" },
      );
      assert.deepEqual(
        [actual.exitCode, actual.stdout, actual.stderr],
        [py.status, py.stdout, py.stderr],
      );
      assert.equal(readFileSync(join(pyHome, "ledger.jsonl"), "utf8"), expected);
    });
  });
});

await test("ledger-check --migrate R3-1: concurrent append before rename does not lose PR-3", () => {
  withMigrateHome(
    ledger(
      select("PR-1", { repo: "old-app" }) + complete("PR-1", { repo: "old-app" }),
      ALIAS_PREFS,
    ),
    (home, assetsPath, env) => {
      const ledgerPath = join(home, "ledger.jsonl");
      let injected = false;
      const result = runLedgerCheck(
        ["--migrate", ...NOW],
        { cwd: home, assetsPath, env },
        {
          optimisticAttempts: 0,
          beforeRename: () => {
            if (!injected) {
              injected = true;
              const current = readFileSync(ledgerPath, "utf8");
              writeFileSync(ledgerPath, current + select("PR-3", { repo: "app" }));
            }
          },
        },
      );
      assert.equal(result.status, "handled");
      assert.equal(result.exitCode, 1);
      assert.ok(result.stdout.includes("ledger changed during alias migration"), result.stdout);
      assert.ok(result.stdout.includes("stop external ledger edits"), result.stdout);
      const after = readFileSync(ledgerPath, "utf8");
      assert.ok(after.includes('"ref":"PR-3"'), `PR-3 was lost: ${after}`);
    },
  );
});

await test("ledger-check --migrate R3-2: preserves non-safe integer and numeric key order byte-for-byte", () => {
  const row =
    '{"9":1,"1":2,"id":9007199254740993,"ts":"2026-01-02T03:04:05Z","event":"select","repo":"old-app","ref":"PR-1"}\n';
  const expected =
    '{"9":1,"1":2,"id":9007199254740993,"ts":"2026-01-02T03:04:05Z","event":"select","repo":"app","ref":"PR-1"}\n';
  withMigrateHome(ledger(row, ALIAS_PREFS), (home, assetsPath, env) => {
    const result = runLedgerCheck(["--migrate", ...NOW], { cwd: home, assetsPath, env });
    assert.equal(result.status, "handled");
    assert.equal(result.exitCode, 0);
    assert.ok(result.stdout.includes("migrated: 1 row(s)"), result.stdout);
    assert.equal(readFileSync(join(home, "ledger.jsonl"), "utf8"), expected);
  });
});

await test("ledger-check --migrate R3-3: alias-only rewrite leaves org/other untouched", () => {
  const row = '{"ts":"2026-01-02T03:04:05Z","event":"select","repo":"org/other","ref":"PR-1"}\n';
  withMigrateHome(ledger(row, ALIAS_PREFS), (home, assetsPath, env) => {
    const ledgerPath = join(home, "ledger.jsonl");
    const migrated = migrateLedger(
      ledgerPath,
      new Map([["old-app", "app"]]),
      "orch.py ledger-check --migrate",
    );
    assert.deepEqual(migrated, { ok: true, migrated: 0 });
    assert.equal(readFileSync(ledgerPath, "utf8"), row);
    // Audit defers on path-shaped repo (`path as a repository`), leaving the file untouched.
    const result = runLedgerCheck(["--migrate", ...NOW], { cwd: home, assetsPath, env });
    assert.equal(result.status, "defer");
    assert.equal(readFileSync(ledgerPath, "utf8"), row);
  });
});

await test("ledger-check --migrate R3-4: EIO on dir fsync reports durability unconfirmed and retry re-runs syncDirectory", () => {
  withMigrateHome(
    ledger(
      select("PR-1", { repo: "old-app" }) + complete("PR-1", { repo: "old-app" }),
      ALIAS_PREFS,
    ),
    (home, assetsPath, env) => {
      let syncCalls = 0;
      const failSync = (): void => {
        syncCalls++;
        const err = new Error("EIO: i/o error, fsync") as NodeJS.ErrnoException;
        err.code = "EIO";
        throw err;
      };
      const first = runLedgerCheck(
        ["--migrate", ...NOW],
        { cwd: home, assetsPath, env },
        { syncDirectory: failSync },
      );
      assert.equal(first.status, "handled");
      assert.equal(first.exitCode, 1);
      assert.equal(syncCalls, 1);
      assert.ok(
        first.stdout.includes("migration applied to 2 of 2 row(s), durability unconfirmed"),
        first.stdout,
      );
      assert.ok(first.stdout.includes("restore directory access"), first.stdout);

      // Second run finds 0 rows to rewrite, yet MUST still run syncDirectory!
      const second = runLedgerCheck(
        ["--migrate", ...NOW],
        { cwd: home, assetsPath, env },
        { syncDirectory: failSync },
      );
      assert.equal(second.status, "handled");
      assert.equal(second.exitCode, 1);
      assert.equal(syncCalls, 2);
      assert.ok(second.stdout.includes("no rows changed, durability unconfirmed"), second.stdout);
      assert.ok(second.stdout.includes("restore directory access"), second.stdout);

      // Third run succeeds once syncDirectory stops failing.
      const third = runLedgerCheck(
        ["--migrate", ...NOW],
        { cwd: home, assetsPath, env },
        {
          syncDirectory: () => {
            syncCalls++;
          },
        },
      );
      assert.equal(third.status, "handled");
      assert.equal(third.exitCode, 0);
      assert.equal(syncCalls, 3);
      assert.ok(third.stdout.includes("migrated: 0 row(s)"), third.stdout);
    },
  );
});

await test("ledger-check --migrate R1: 0555 dir with rotate_bytes > 0 defers before lock probe", () => {
  withMigrateHome(
    {
      ...ledger(select("PR-1", { repo: "old-app" }), {
        "assets.yaml":
          "preferences:\n  ledger:\n    rotate_bytes: 10000\n    repo_aliases: {old-app: app}\n",
      }),
      lock: false,
      after: (home) => chmodSync(home, 0o555),
    },
    (home, assetsPath, env) => {
      const result = runLedgerCheck(["--migrate", ...NOW], { cwd: home, assetsPath, env });
      assert.equal(result.status, "defer");
      assert.equal(result.reason, "ledger directory is not writable");
    },
  );
});

for (const [label, extra, lockMode] of [
  ["F4: usage rollup index without usage file", { "ledger.jsonl.usage.jsonl.rollup": "{}" }, false],
  [
    "F4: usage rollup segment without usage file",
    { "ledger.jsonl.usage.jsonl.rollup-0000000000000001": "" },
    false,
  ],
  ["F5: NaN in JSON row", {}, false],
  ["invalid UTF-8", {}, false],
  ["bare CR", {}, false],
  ["incomplete trailing line", {}, false],
  ["corrupt main lock", {}, "corrupt-main"],
  ["corrupt usage lock", {}, "corrupt-usage"],
] as const) {
  await test(`ledger-check --migrate defers before locking: ${label}`, () => {
    const body =
      label === "F5: NaN in JSON row"
        ? '{"ts":"2026-01-02T03:04:05Z","event":"select","repo":"old-app","x":NaN}\n'
        : label === "invalid UTF-8"
          ? Buffer.from([0x7b, 0xff, 0x7d, 0x0a])
          : label === "bare CR"
            ? select("PR-1", { repo: "old-app" }).replaceAll("\n", "\r")
            : label === "incomplete trailing line"
              ? '{"ts":"2026-01-02T03:04:05Z","event":"select","repo":"old-app"'
              : select("PR-1", { repo: "old-app" });
    withMigrateHome(
      {
        ...ledger(body, { ...ALIAS_PREFS, ...extra }),
        lock: false,
        after: (home) => {
          if (lockMode === "corrupt-main")
            writeFileSync(join(home, `ledger.jsonl${LEDGER_LOCK}`), "corrupt");
          if (lockMode === "corrupt-usage")
            writeFileSync(join(home, `ledger.jsonl.usage.jsonl${LEDGER_LOCK}`), "corrupt");
        },
      },
      (home, assetsPath, env) => {
        const result = runLedgerCheck(["--migrate", ...NOW], { cwd: home, assetsPath, env });
        assert.equal(result.status, "defer", `${label}: ${JSON.stringify(result)}`);
        if (lockMode === false) {
          assert.equal(
            lstatSync(join(home, `ledger.jsonl${LEDGER_LOCK}`), { throwIfNoEntry: false }),
            undefined,
            "must not create main lock when deferring",
          );
          assert.equal(
            lstatSync(join(home, `ledger.jsonl.usage.jsonl${LEDGER_LOCK}`), {
              throwIfNoEntry: false,
            }),
            undefined,
            "must not create usage lock when deferring",
          );
        }
      },
    );
  });
}

// --- Round 1 review regression tests (F1–F6) ---

const orchTemps = (dir: string): string[] =>
  readdirSync(dir).filter((name) => name.startsWith(".orch-"));

await test("ledger-check --migrate F1: concurrent append after first rename does not lose PR-3", () => {
  const archiveName = "ledger.jsonl.archive-0000000000000001";
  const archiveBody = select("PR-1", { repo: "old-app" });
  const activeBody = select("PR-2", { repo: "old-app" });
  withMigrateHome(
    ledger(activeBody, { [archiveName]: archiveBody, ...ALIAS_PREFS }),
    (home, assetsPath, env) => {
      const ledgerPath = join(home, "ledger.jsonl");
      let injected = false;
      const result = runLedgerCheck(
        ["--migrate", ...NOW],
        { cwd: home, assetsPath, env },
        {
          optimisticAttempts: 0,
          afterRename: (target) => {
            if (!injected && target.endsWith(archiveName)) {
              injected = true;
              writeFileSync(ledgerPath, activeBody + select("PR-3", { repo: "app" }));
            }
          },
        },
      );
      assert.equal(result.status, "handled");
      assert.equal(result.exitCode, 1);
      assert.ok(result.stdout.includes("ledger changed during alias migration"), result.stdout);
      const after = readFileSync(ledgerPath, "utf8");
      assert.ok(after.includes('"ref":"PR-3"'), `PR-3 was lost: ${after}`);
      assert.deepEqual(orchTemps(home), [], "must clean up remaining .orch- temp files");
    },
  );
});

await test("ledger-check --migrate F2: succeeds in a non-Node binary with no pre-existing lock", () => {
  const input = select("PR-1", { repo: "old-app" }) + complete("PR-1", { repo: "old-app" });
  withMigrateHome({ ...ledger(input, ALIAS_PREFS), lock: false }, (home, assetsPath, env) => {
    const [node = ""] = process.argv;
    process.argv[0] = "scriptc";
    try {
      const result = runLedgerCheck(["--migrate", ...NOW], { cwd: home, assetsPath, env });
      assert.equal(result.status, "handled", JSON.stringify(result));
      assert.equal(result.exitCode, 0);
      assert.ok(result.stdout.includes("migrated: 2 row(s)"), result.stdout);
    } finally {
      process.argv[0] = node;
    }
  });
});

await test("ledger-check --migrate F3: old-app + org/other defers without migrating or creating locks", () => {
  const input =
    select("PR-1", { repo: "old-app" }) +
    '{"ts":"2026-01-02T03:04:05Z","event":"select","repo":"org/other","ref":"PR-2"}\n';
  withMigrateHome({ ...ledger(input, ALIAS_PREFS), lock: false }, (home, assetsPath, env) => {
    const result = runLedgerCheck(["--migrate", ...NOW], { cwd: home, assetsPath, env });
    assert.equal(result.status, "defer", JSON.stringify(result));
    assert.equal(readFileSync(join(home, "ledger.jsonl"), "utf8"), input);
    assert.equal(
      lstatSync(join(home, `ledger.jsonl${LEDGER_LOCK}`), { throwIfNoEntry: false }),
      undefined,
      "must not create main lock when deferring",
    );
    assert.equal(
      lstatSync(join(home, `ledger.jsonl.usage.jsonl${LEDGER_LOCK}`), { throwIfNoEntry: false }),
      undefined,
      "must not create usage lock when deferring",
    );
  });
});

await test("ledger-check --migrate F3: alias expanding size >= rotate_bytes defers before writing", () => {
  const input = select("PR-1", { repo: "a" });
  const expandPrefs = prefs(
    "rotate_bytes: " +
      (Buffer.byteLength(input, "utf8") + 5) +
      "\n    repo_aliases: {a: very-long-repo-name}",
  );
  withMigrateHome({ ...ledger(input, expandPrefs), lock: false }, (home, assetsPath, env) => {
    const result = runLedgerCheck(["--migrate", ...NOW], { cwd: home, assetsPath, env });
    assert.equal(result.status, "defer", JSON.stringify(result));
    assert.equal(result.reason, "ledger needs rotation");
    assert.equal(readFileSync(join(home, "ledger.jsonl"), "utf8"), input);
    assert.equal(
      lstatSync(join(home, `ledger.jsonl${LEDGER_LOCK}`), { throwIfNoEntry: false }),
      undefined,
    );
  });
});

await test("ledger-check --migrate F4: leading UTF-8 BOM preserves first row and migrates second row", () => {
  const bomRow = "\ufeff" + select("PR-1", { repo: "old-app" });
  const secondRow = select("PR-2", { repo: "old-app" });
  const input = Buffer.from(bomRow + secondRow, "utf8");
  const expected = Buffer.from(bomRow + select("PR-2", { repo: "app" }), "utf8");
  withMigrateHome(ledger(input, ALIAS_PREFS), (home) => {
    const ledgerPath = join(home, "ledger.jsonl");
    const result = migrateLedger(
      ledgerPath,
      new Map([["old-app", "app"]]),
      "orch.py ledger-check --migrate",
    );
    assert.deepEqual(result, { ok: true, migrated: 1 });
    assert.deepEqual(readFileSync(ledgerPath), expected);
    // Match Python byte-for-byte.
    withMigrateHome(ledger(input, ALIAS_PREFS), (pyHome, pyAssets, pyEnv) => {
      const py = spawnSync(
        "python3",
        ["-I", "-B", orch.pathname, "ledger-check", "--migrate", ...NOW],
        { cwd: pyHome, env: { ...pyEnv, AGENT_ORCHESTRATION_ASSETS: pyAssets }, encoding: "utf8" },
      );
      assert.equal(py.status, 0, py.stdout + py.stderr);
      assert.deepEqual(readFileSync(join(pyHome, "ledger.jsonl")), expected);
    });
  });
});

await test("ledger-check --migrate F5: EIO on second rename + EIO on dir fsync reports durability unconfirmed", () => {
  const archiveName = "ledger.jsonl.archive-0000000000000001";
  const archiveBody = select("PR-1", { repo: "old-app" });
  const activeBody = select("PR-2", { repo: "old-app" });
  withMigrateHome(
    ledger(activeBody, { [archiveName]: archiveBody, ...ALIAS_PREFS }),
    (home, assetsPath, env) => {
      let renames = 0;
      const result = runLedgerCheck(
        ["--migrate", ...NOW],
        { cwd: home, assetsPath, env },
        {
          replaceSegment: (tmp, target) => {
            renames++;
            if (renames === 2) {
              const err = new Error("EIO: i/o error, rename") as NodeJS.ErrnoException;
              err.code = "EIO";
              throw err;
            }
            renameSync(tmp, target);
          },
          syncDirectory: () => {
            const err = new Error("EIO: i/o error, fsync") as NodeJS.ErrnoException;
            err.code = "EIO";
            throw err;
          },
        },
      );
      assert.equal(result.status, "handled");
      assert.equal(result.exitCode, 1);
      assert.ok(
        result.stdout.includes("migration applied to 1 of 2 row(s), durability unconfirmed"),
        result.stdout,
      );
      assert.deepEqual(orchTemps(home), [], "must clean up remaining .orch- temp files");
    },
  );
});

await test("ledger-check --migrate F6: rollup during final revision check leaves zero .orch- temps", () => {
  const input = select("PR-1", { repo: "old-app" });
  withMigrateHome(ledger(input, ALIAS_PREFS), (home) => {
    const ledgerPath = join(home, "ledger.jsonl");
    assert.throws(() =>
      migrateLedger(ledgerPath, new Map([["old-app", "app"]]), "orch.py ledger-check --migrate", {
        optimisticAttempts: 0,
        beforeRename: () => {
          writeFileSync(join(home, "ledger.jsonl.rollup"), "{}");
        },
      }),
    );
    assert.deepEqual(orchTemps(home), [], "must clean up .orch- temp files on rollup defer");
  });
});

await test("ledger-check --migrate F6: lock acquisition failure leaves zero .orch- temps", () => {
  const input = select("PR-1", { repo: "old-app" });
  withMigrateHome(ledger(input, ALIAS_PREFS), (home) => {
    const ledgerPath = join(home, "ledger.jsonl");
    const result = migrateLedger(
      ledgerPath,
      new Map([["old-app", "app"]]),
      "orch.py ledger-check --migrate",
      {
        withLocks: () => {
          const err = new Error("SQLITE_BUSY: database is locked") as NodeJS.ErrnoException;
          err.code = "SQLITE_BUSY";
          throw err;
        },
      },
    );
    assert.equal(result.ok, false);
    assert.deepEqual(orchTemps(home), [], "must clean up .orch- temp files on lock failure");
  });
});

// --- Round 2 review regression tests (F3a, F3b, F4) ---

await test("ledger-check --migrate F3a: alias target rejected by auditor defers with zero writes and zero locks", () => {
  const input = select("PR-1", { repo: "old-app" }) + complete("PR-1", { repo: "old-app" });
  const spacePrefs = prefs('repo_aliases: {"old-app": "new app"}');
  withMigrateHome({ ...ledger(input, spacePrefs), lock: false }, (home, assetsPath, env) => {
    const ledgerPath = join(home, "ledger.jsonl");
    const result = runLedgerCheck(["--migrate", ...NOW], { cwd: home, assetsPath, env });
    assert.equal(result.status, "defer", JSON.stringify(result));
    assert.equal(readFileSync(ledgerPath, "utf8"), input);
    assert.equal(
      lstatSync(join(home, `ledger.jsonl${LEDGER_LOCK}`), { throwIfNoEntry: false }),
      undefined,
      "must not create main lock when deferring",
    );
    assert.equal(
      lstatSync(join(home, `ledger.jsonl.usage.jsonl${LEDGER_LOCK}`), { throwIfNoEntry: false }),
      undefined,
      "must not create usage lock when deferring",
    );
    // Python migrates both rows and exits 0.
    withMigrateHome({ ...ledger(input, spacePrefs), lock: false }, (pyHome, pyAssets, pyEnv) => {
      const py = spawnSync(
        "python3",
        ["-I", "-B", orch.pathname, "ledger-check", "--migrate", ...NOW],
        { cwd: pyHome, env: { ...pyEnv, AGENT_ORCHESTRATION_ASSETS: pyAssets }, encoding: "utf8" },
      );
      assert.equal(py.status, 0, py.stdout + py.stderr);
    });
  });
});

await test("ledger-check --migrate F3b: concurrent growth before retry aborts without publishing >= rotate_bytes", () => {
  const initial = select("PR-1", { repo: "a" });
  const grown = initial + select("PR-2", { repo: "a" });
  // Initial projected size is under 147, grown raw size is 142 (< 147), grown migrated size is 178 (>= 147).
  const target = "very-long-repo-name";
  assert.equal(Buffer.byteLength(grown, "utf8"), 142);
  assert.equal(Buffer.byteLength(grown.replaceAll('"a"', `"${target}"`), "utf8"), 178);
  const rotatePrefs = prefs(`rotate_bytes: 147\n    repo_aliases: {a: ${target}}`);
  withMigrateHome(ledger(initial, rotatePrefs), (home, assetsPath, env) => {
    const ledgerPath = join(home, "ledger.jsonl");
    let injected = false;
    const result = runLedgerCheck(
      ["--migrate", ...NOW],
      { cwd: home, assetsPath, env },
      {
        beforeRename: () => {
          if (!injected) {
            injected = true;
            writeFileSync(ledgerPath, grown);
          }
        },
      },
    );
    assert.equal(result.status, "handled", JSON.stringify(result));
    assert.equal(result.exitCode, 1, JSON.stringify(result));
    assert.equal(readFileSync(ledgerPath, "utf8"), grown, "must not overwrite with 178 bytes");
    assert.deepEqual(orchTemps(home), [], "must not leave .orch- temp files behind");
  });
});

await test("ledger-check --migrate F4: public runLedgerCheck defers on leading UTF-8 BOM with zero writes and zero locks", () => {
  const bomRow = "\ufeff" + select("PR-1", { repo: "old-app" });
  const secondRow = select("PR-2", { repo: "old-app" });
  const input = Buffer.from(bomRow + secondRow, "utf8");
  withMigrateHome({ ...ledger(input, ALIAS_PREFS), lock: false }, (home, assetsPath, env) => {
    const ledgerPath = join(home, "ledger.jsonl");
    const result = runLedgerCheck(["--migrate", ...NOW], { cwd: home, assetsPath, env });
    assert.equal(result.status, "defer", JSON.stringify(result));
    assert.equal(result.reason, "ledger row needs Python");
    assert.deepEqual(readFileSync(ledgerPath), input);
    assert.equal(
      lstatSync(join(home, `ledger.jsonl${LEDGER_LOCK}`), { throwIfNoEntry: false }),
      undefined,
      "must not create main lock when deferring",
    );
    assert.equal(
      lstatSync(join(home, `ledger.jsonl.usage.jsonl${LEDGER_LOCK}`), { throwIfNoEntry: false }),
      undefined,
      "must not create usage lock when deferring",
    );
  });
});

// --- Round 4 review regression tests (R4-1, R4-2, R4-3) ---

await test("ledger-check --migrate R4-1: external append right before second renameSync triggers MigrationConflict and preserves PR-3", () => {
  const archiveName = "ledger.jsonl.archive-0000000000000001";
  const archiveBody = select("PR-1", { repo: "old-app" });
  const activeBody = select("PR-2", { repo: "old-app" });
  withMigrateHome(
    ledger(activeBody, { [archiveName]: archiveBody, ...ALIAS_PREFS }),
    (home, assetsPath, env) => {
      const ledgerPath = join(home, "ledger.jsonl");
      let injected = false;
      const result = runLedgerCheck(
        ["--migrate", ...NOW],
        { cwd: home, assetsPath, env },
        {
          optimisticAttempts: 0,
          beforeSegmentReplace: (target) => {
            if (!injected && target === ledgerPath) {
              injected = true;
              writeFileSync(ledgerPath, activeBody + select("PR-3", { repo: "app" }));
            }
          },
        },
      );
      assert.equal(result.status, "handled", JSON.stringify(result));
      assert.equal(result.exitCode, 1, JSON.stringify(result));
      assert.ok(result.stdout.includes("ledger changed during alias migration"), result.stdout);
      const after = readFileSync(ledgerPath, "utf8");
      assert.ok(after.includes('"ref":"PR-3"'), `PR-3 was lost: ${after}`);
      assert.deepEqual(orchTemps(home), [], "must clean up remaining .orch- temp files");
    },
  );
});

await test("ledger-check --migrate R4-2: concurrent writer adding non-plain repo before retry throws MigrationConflict before publishing", () => {
  const initial = select("PR-1", { repo: "old-app" });
  const grown = initial + select("PR-2", { repo: "team project" });
  withMigrateHome(ledger(initial, ALIAS_PREFS), (home, assetsPath, env) => {
    const ledgerPath = join(home, "ledger.jsonl");
    let injected = false;
    const result = runLedgerCheck(
      ["--migrate", ...NOW],
      { cwd: home, assetsPath, env },
      {
        beforeRename: () => {
          if (!injected) {
            injected = true;
            writeFileSync(ledgerPath, grown);
          }
        },
      },
    );
    assert.equal(result.status, "handled", JSON.stringify(result));
    assert.equal(result.exitCode, 1, JSON.stringify(result));
    assert.ok(result.stdout.includes("ledger changed during alias migration"), result.stdout);
    assert.equal(readFileSync(ledgerPath, "utf8"), grown, "must not rewrite PR-1 before failing");
    assert.deepEqual(orchTemps(home), [], "must not leave .orch- temp files behind");
  });
});

await test("ledger-check --migrate R4-3: rotate_bytes with UTF-8 note in rewritten row defers cleanly (Python escapes and rotates)", () => {
  const utf8Row = select("PR-1", { repo: "old-app", note: "ñ".repeat(20) });
  // Raw UTF-8 is < 236 bytes, while Python json.dumps(..., ensure_ascii=True) escapes to 300+ bytes (>= 236).
  const rawBytes = Buffer.byteLength(utf8Row, "utf8");
  assert.ok(rawBytes < 236, `expected raw UTF-8 row < 236 bytes, got ${rawBytes}`);
  const rotatePrefs = prefs("rotate_bytes: 236\n    repo_aliases: {old-app: app}");
  withMigrateHome({ ...ledger(utf8Row, rotatePrefs), lock: false }, (home, assetsPath, env) => {
    const ledgerPath = join(home, "ledger.jsonl");
    const result = runLedgerCheck(["--migrate", ...NOW], { cwd: home, assetsPath, env });
    assert.equal(result.status, "defer", JSON.stringify(result));
    assert.equal(readFileSync(ledgerPath, "utf8"), utf8Row);
    assert.equal(
      lstatSync(join(home, `ledger.jsonl${LEDGER_LOCK}`), { throwIfNoEntry: false }),
      undefined,
      "must not create main lock when deferring",
    );
    assert.equal(
      lstatSync(join(home, `ledger.jsonl.usage.jsonl${LEDGER_LOCK}`), { throwIfNoEntry: false }),
      undefined,
      "must not create usage lock when deferring",
    );
    // Python escapes non-ASCII to \uXXXX, rotates cleanly, and exits 0.
    withMigrateHome({ ...ledger(utf8Row, rotatePrefs), lock: false }, (pyHome, pyAssets, pyEnv) => {
      const py = spawnSync(
        "python3",
        ["-I", "-B", orch.pathname, "ledger-check", "--migrate", ...NOW],
        {
          cwd: pyHome,
          env: { ...pyEnv, AGENT_ORCHESTRATION_ASSETS: pyAssets },
          encoding: "utf8",
        },
      );
      assert.equal(py.status, 0, py.stdout + py.stderr);
    });
  });
});

// --- Round 1 review regression tests on PR #2573 (F1, F2) ---

await test("ledger-check --migrate F1 (archived): rotate_bytes with UTF-8 note in archived segment defers before locking", () => {
  const archiveName = "ledger.jsonl.archive-0000000000000001";
  const utf8Row = select("PR-1", { repo: "old-app", note: "ñ".repeat(20) });
  const activeRow = select("PR-2", { repo: "app" });
  assert.ok(Buffer.byteLength(utf8Row, "utf8") < 236);
  const rotatePrefs = prefs("rotate_bytes: 236\n    repo_aliases: {old-app: app}");
  withMigrateHome(
    { ...ledger(activeRow, { [archiveName]: utf8Row, ...rotatePrefs }), lock: false },
    (home, assetsPath, env) => {
      const result = runLedgerCheck(["--migrate", ...NOW], { cwd: home, assetsPath, env });
      assert.equal(result.status, "defer", JSON.stringify(result));
      assert.equal(readFileSync(join(home, archiveName), "utf8"), utf8Row);
      assert.equal(readFileSync(join(home, "ledger.jsonl"), "utf8"), activeRow);
      assert.equal(
        lstatSync(join(home, `ledger.jsonl${LEDGER_LOCK}`), { throwIfNoEntry: false }),
        undefined,
        "must not create main lock when deferring",
      );
      assert.equal(
        lstatSync(join(home, `ledger.jsonl.usage.jsonl${LEDGER_LOCK}`), { throwIfNoEntry: false }),
        undefined,
        "must not create usage lock when deferring",
      );
      assert.deepEqual(orchTemps(home), [], "must not leave .orch- temp files behind");
      // Python migrates and exits 0.
      withMigrateHome(
        { ...ledger(activeRow, { [archiveName]: utf8Row, ...rotatePrefs }), lock: false },
        (pyHome, pyAssets, pyEnv) => {
          const py = spawnSync(
            "python3",
            ["-I", "-B", orch.pathname, "ledger-check", "--migrate", ...NOW],
            {
              cwd: pyHome,
              env: { ...pyEnv, AGENT_ORCHESTRATION_ASSETS: pyAssets },
              encoding: "utf8",
            },
          );
          assert.equal(py.status, 0, py.stdout + py.stderr);
        },
      );
    },
  );
});

await test("ledger-check --migrate F2 (empty repo): concurrent writer appending repo: '' throws MigrationConflict before publishing", () => {
  const initial = select("PR-1", { repo: "old-app" });
  const grown = initial + select("PR-2", { repo: "" });
  withMigrateHome(ledger(initial, ALIAS_PREFS), (home, assetsPath, env) => {
    const ledgerPath = join(home, "ledger.jsonl");
    let injected = false;
    const result = runLedgerCheck(
      ["--migrate", ...NOW],
      { cwd: home, assetsPath, env },
      {
        beforeRename: () => {
          if (!injected) {
            injected = true;
            writeFileSync(ledgerPath, grown);
          }
        },
      },
    );
    assert.equal(result.status, "handled", JSON.stringify(result));
    assert.equal(result.exitCode, 1, JSON.stringify(result));
    assert.ok(result.stdout.includes("ledger changed during alias migration"), result.stdout);
    assert.equal(readFileSync(ledgerPath, "utf8"), grown, "must not rewrite PR-1 before failing");
    assert.deepEqual(orchTemps(home), [], "must not leave .orch- temp files behind");
  });
});

// --- Round 2 review regression test on PR #2573 (F3) ---

await test("ledger-check --migrate F3 (usage empty repo): migrates PR-1 and exits 0 matching Python", () => {
  const body = select("PR-1", { repo: "old-app" }) + line({ event: "usage", repo: "" });
  withMigrateHome(ledger(body, ALIAS_PREFS), (home, assetsPath, env) => {
    const result = runLedgerCheck(["--migrate", ...NOW], { cwd: home, assetsPath, env });
    assert.equal(result.status, "handled", JSON.stringify(result));
    assert.equal(result.exitCode, 0, JSON.stringify(result));
    assert.ok(result.stdout.includes("migrated: 1 row(s)"), result.stdout);
    const migrated = readFileSync(join(home, "ledger.jsonl"), "utf8");
    assert.equal(migrated, select("PR-1", { repo: "app" }) + line({ event: "usage", repo: "" }));
    // Compare with Python on an identical ledger.
    withMigrateHome(ledger(body, ALIAS_PREFS), (pyHome, pyAssets, pyEnv) => {
      const py = spawnSync(
        "python3",
        ["-I", "-B", orch.pathname, "ledger-check", "--migrate", ...NOW],
        {
          cwd: pyHome,
          env: { ...pyEnv, AGENT_ORCHESTRATION_ASSETS: pyAssets },
          encoding: "utf8",
        },
      );
      assert.equal(py.status, 0, py.stdout + py.stderr);
      assert.equal(py.stdout, result.stdout);
      assert.equal(readFileSync(join(pyHome, "ledger.jsonl"), "utf8"), migrated);
    });
  });
});
