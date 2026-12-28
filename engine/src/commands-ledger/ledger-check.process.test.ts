// Differential parity for the `ledger-check` audit: orch.py and the port read the same files in the
// same time zone. Neither side may change the tree of a handled case.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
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
  [
    "migrate with alias rewrite",
    ["--migrate"],
    {
      home: {
        "assets.yaml": "version: 1\npreferences:\n  ledger:\n    repo_aliases: {old-app: app}\n",
        "ledger.jsonl":
          JSON.stringify({
            ts: "2026-01-02T03:04:05Z",
            event: "select",
            repo: "old-app",
            ref: "PR-1",
          }) + "\n",
      },
    },
  ],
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

await test("R2: ledger-check --migrate with repo_aliases and rotate_bytes 0 creates both locks", () => {
  const box = mkdtempSync(join(tmpdir(), "ledger-migrate-r2-"));
  try {
    const assetsPath = join(box, "assets.yaml");
    const ledgerPath = join(box, "ledger.jsonl");
    writeFileSync(
      assetsPath,
      "version: 1\npreferences:\n  ledger:\n    rotate_bytes: 0\n    repo_aliases: {old-app: app}\n",
    );
    writeFileSync(ledgerPath, select("app"));
    const env: Record<string, string> = {
      PATH: process.env.PATH ?? "",
      HOME: box,
      AGENT_ORCHESTRATION_ASSETS: assetsPath,
      LANG: "C.UTF-8",
      ...(process.env.TZ === undefined ? {} : { TZ: process.env.TZ }),
    };
    const actual = runLedgerCommand("ledger-check", ["--migrate"], { cwd: box, assetsPath, env });
    assert.equal(actual.status, "handled", JSON.stringify(actual));
    assert.equal(actual.exitCode, 0);
    assert.equal(existsSync(join(box, `ledger.jsonl${LEDGER_LOCK}`)), true);
    assert.equal(existsSync(join(box, `ledger.jsonl.usage.jsonl${LEDGER_LOCK}`)), true);
  } finally {
    rmSync(box, { recursive: true, force: true });
  }
});

await test("R2: ledger-check --migrate with incomplete trailing line defers with zero locks", () => {
  const box = mkdtempSync(join(tmpdir(), "ledger-migrate-r2-tail-"));
  try {
    const assetsPath = join(box, "assets.yaml");
    const ledgerPath = join(box, "ledger.jsonl");
    writeFileSync(
      assetsPath,
      "version: 1\npreferences:\n  ledger:\n    rotate_bytes: 0\n    repo_aliases: {old-app: app}\n",
    );
    writeFileSync(ledgerPath, '{"event":"select","repo":"app","ref":"PR-1"}');
    const env: Record<string, string> = {
      PATH: process.env.PATH ?? "",
      HOME: box,
      AGENT_ORCHESTRATION_ASSETS: assetsPath,
      LANG: "C.UTF-8",
      ...(process.env.TZ === undefined ? {} : { TZ: process.env.TZ }),
    };
    const actual = runLedgerCommand("ledger-check", ["--migrate"], { cwd: box, assetsPath, env });
    assert.equal(actual.status, "defer", JSON.stringify(actual));
    assert.equal(existsSync(join(box, `ledger.jsonl${LEDGER_LOCK}`)), false);
    assert.equal(existsSync(join(box, `ledger.jsonl.usage.jsonl${LEDGER_LOCK}`)), false);
  } finally {
    rmSync(box, { recursive: true, force: true });
  }
});

await test("R2a: ledger-check --migrate with corrupt usage lock and no main lock defers with zero writes", () => {
  const box = mkdtempSync(join(tmpdir(), "ledger-migrate-r2a-"));
  try {
    const assetsPath = join(box, "assets.yaml");
    const ledgerPath = join(box, "ledger.jsonl");
    const usageLock = join(box, `ledger.jsonl.usage.jsonl${LEDGER_LOCK}`);
    writeFileSync(
      assetsPath,
      "version: 1\npreferences:\n  ledger:\n    rotate_bytes: 1048576\n    repo_aliases: {old-app: app}\n",
    );
    writeFileSync(ledgerPath, select("app"));
    const corrupt = "garbage".repeat(100);
    writeFileSync(usageLock, corrupt);
    chmodSync(usageLock, 0o600);
    const env: Record<string, string> = {
      PATH: process.env.PATH ?? "",
      HOME: box,
      AGENT_ORCHESTRATION_ASSETS: assetsPath,
      LANG: "C.UTF-8",
      ...(process.env.TZ === undefined ? {} : { TZ: process.env.TZ }),
    };
    const actual = runLedgerCommand("ledger-check", ["--migrate"], { cwd: box, assetsPath, env });
    assert.equal(actual.status, "defer", JSON.stringify(actual));
    assert.equal(existsSync(join(box, `ledger.jsonl${LEDGER_LOCK}`)), false);
    assert.equal(readFileSync(usageLock, "utf8"), corrupt);
  } finally {
    rmSync(box, { recursive: true, force: true });
  }
});

await test("F1: ledger-check --migrate with corrupt 0600 main lock, rotate_bytes 0 and repo_aliases defers with zero writes", () => {
  const box = mkdtempSync(join(tmpdir(), "ledger-migrate-f1-"));
  try {
    const assetsPath = join(box, "assets.yaml");
    const ledgerPath = join(box, "ledger.jsonl");
    const mainLock = join(box, `ledger.jsonl${LEDGER_LOCK}`);
    const usageLock = join(box, `ledger.jsonl.usage.jsonl${LEDGER_LOCK}`);
    writeFileSync(
      assetsPath,
      "version: 1\npreferences:\n  ledger:\n    rotate_bytes: 0\n    repo_aliases: {old-app: app}\n",
    );
    writeFileSync(ledgerPath, select("app"));
    const corrupt = "garbage".repeat(100);
    writeFileSync(mainLock, corrupt);
    chmodSync(mainLock, 0o600);
    const env: Record<string, string> = {
      PATH: process.env.PATH ?? "",
      HOME: box,
      AGENT_ORCHESTRATION_ASSETS: assetsPath,
      LANG: "C.UTF-8",
      ...(process.env.TZ === undefined ? {} : { TZ: process.env.TZ }),
    };
    const actual = runLedgerCommand("ledger-check", ["--migrate"], { cwd: box, assetsPath, env });
    assert.equal(actual.status, "defer", JSON.stringify(actual));
    assert.equal(readFileSync(mainLock, "utf8"), corrupt);
    assert.equal(existsSync(usageLock), false);
    const py = spawnSync("python3", [orch.pathname, "ledger-check", "--migrate"], {
      cwd: box,
      env,
      encoding: "utf8",
      timeout: 10_000,
    });
    assert.ifError(py.error);
    assert.equal(py.status, 1);
    assert.equal(readFileSync(mainLock, "utf8"), corrupt);
    assert.equal(existsSync(usageLock), false);
  } finally {
    rmSync(box, { recursive: true, force: true });
  }
});

await test("R1: ledger-check --migrate with invalid UTF-8 archived usage segment defers with zero locks", () => {
  const box = mkdtempSync(join(tmpdir(), "ledger-migrate-r1-utf8-"));
  try {
    const assetsPath = join(box, "assets.yaml");
    const ledgerPath = join(box, "ledger.jsonl");
    const usageArchive = join(box, "ledger.jsonl.usage.jsonl.archive-0000000000000001");
    writeFileSync(
      assetsPath,
      "version: 1\npreferences:\n  ledger:\n    rotate_bytes: 0\n    repo_aliases: {old-app: app}\n",
    );
    writeFileSync(ledgerPath, select("app"));
    writeFileSync(usageArchive, Buffer.from([0xff, 0x0a]));
    const env: Record<string, string> = {
      PATH: process.env.PATH ?? "",
      HOME: box,
      AGENT_ORCHESTRATION_ASSETS: assetsPath,
      LANG: "C.UTF-8",
      ...(process.env.TZ === undefined ? {} : { TZ: process.env.TZ }),
    };
    const actual = runLedgerCommand("ledger-check", ["--migrate"], { cwd: box, assetsPath, env });
    assert.equal(actual.status, "defer", JSON.stringify(actual));
    assert.equal(existsSync(join(box, `ledger.jsonl${LEDGER_LOCK}`)), false);
    assert.equal(existsSync(join(box, `ledger.jsonl.usage.jsonl${LEDGER_LOCK}`)), false);
    const py = spawnSync("python3", [orch.pathname, "ledger-check", "--migrate"], {
      cwd: box,
      env,
      encoding: "utf8",
      timeout: 10_000,
    });
    assert.ifError(py.error);
    assert.equal(py.status, 1);
    assert.equal(existsSync(join(box, `ledger.jsonl${LEDGER_LOCK}`)), false);
    assert.equal(existsSync(join(box, `ledger.jsonl.usage.jsonl${LEDGER_LOCK}`)), false);
  } finally {
    rmSync(box, { recursive: true, force: true });
  }
});

await test("R3 F1: ledger-check --migrate with CR-separated rows in archived usage segment defers with zero locks", () => {
  const box = mkdtempSync(join(tmpdir(), "ledger-migrate-r3-f1-"));
  try {
    const assetsPath = join(box, "assets.yaml");
    const ledgerPath = join(box, "ledger.jsonl");
    const usageArchive = join(box, "ledger.jsonl.usage.jsonl.archive-0000000000000001");
    writeFileSync(
      assetsPath,
      "version: 1\npreferences:\n  ledger:\n    rotate_bytes: 0\n    repo_aliases: {old-app: app}\n",
    );
    writeFileSync(ledgerPath, select("app"));
    writeFileSync(
      usageArchive,
      `${select("app").trimEnd()}\r${select("app", { repo: "old-app" })}`,
    );
    const env: Record<string, string> = {
      PATH: process.env.PATH ?? "",
      HOME: box,
      AGENT_ORCHESTRATION_ASSETS: assetsPath,
      LANG: "C.UTF-8",
      ...(process.env.TZ === undefined ? {} : { TZ: process.env.TZ }),
    };
    const actual = runLedgerCommand("ledger-check", ["--migrate"], { cwd: box, assetsPath, env });
    assert.equal(actual.status, "defer", JSON.stringify(actual));
    assert.equal(existsSync(join(box, `ledger.jsonl${LEDGER_LOCK}`)), false);
    assert.equal(existsSync(join(box, `ledger.jsonl.usage.jsonl${LEDGER_LOCK}`)), false);
    const py = spawnSync("python3", [orch.pathname, "ledger-check", "--migrate"], {
      cwd: box,
      env,
      encoding: "utf8",
      timeout: 10_000,
    });
    assert.ifError(py.error);
    assert.equal(py.status, 0, py.stderr);
    assert.equal(py.stdout.startsWith("migrated: 1 row(s)\n"), true, py.stdout);
  } finally {
    rmSync(box, { recursive: true, force: true });
  }
});

await test("F4: ledger-check --migrate with usage rollup index and compacted segment defers with zero locks", () => {
  const box = mkdtempSync(join(tmpdir(), "ledger-migrate-f4-"));
  try {
    const assetsPath = join(box, "assets.yaml");
    const ledgerPath = join(box, "ledger.jsonl");
    const usageIndex = join(box, "ledger.jsonl.usage.jsonl.rollup");
    const usageSegment = join(box, "ledger.jsonl.usage.jsonl.rollup-0000000000000001");
    writeFileSync(
      assetsPath,
      "version: 1\npreferences:\n  ledger:\n    rotate_bytes: 0\n    repo_aliases: {old-app: app}\n",
    );
    writeFileSync(ledgerPath, select("app"));
    writeFileSync(
      usageIndex,
      JSON.stringify({ version: 1, through: "0000000000000001", sources: {} }),
    );
    writeFileSync(usageSegment, select("app", { repo: "old-app" }));
    const env: Record<string, string> = {
      PATH: process.env.PATH ?? "",
      HOME: box,
      AGENT_ORCHESTRATION_ASSETS: assetsPath,
      LANG: "C.UTF-8",
      ...(process.env.TZ === undefined ? {} : { TZ: process.env.TZ }),
    };
    const actual = runLedgerCommand("ledger-check", ["--migrate"], { cwd: box, assetsPath, env });
    assert.equal(actual.status, "defer", JSON.stringify(actual));
    assert.equal(existsSync(join(box, `ledger.jsonl${LEDGER_LOCK}`)), false);
    assert.equal(existsSync(join(box, `ledger.jsonl.usage.jsonl${LEDGER_LOCK}`)), false);
    const py = spawnSync("python3", [orch.pathname, "ledger-check", "--migrate"], {
      cwd: box,
      env,
      encoding: "utf8",
      timeout: 10_000,
    });
    assert.ifError(py.error);
    assert.equal(py.status, 0, py.stderr);
    assert.equal(py.stdout.startsWith("migrated: 1 row(s)\n"), true, py.stdout);
  } finally {
    rmSync(box, { recursive: true, force: true });
  }
});

await test("F5: ledger-check --migrate with NaN in archived usage row defers with zero locks", () => {
  const box = mkdtempSync(join(tmpdir(), "ledger-migrate-f5-"));
  try {
    const assetsPath = join(box, "assets.yaml");
    const ledgerPath = join(box, "ledger.jsonl");
    const usageArchive = join(box, "ledger.jsonl.usage.jsonl.archive-0000000000000001");
    writeFileSync(
      assetsPath,
      "version: 1\npreferences:\n  ledger:\n    rotate_bytes: 0\n    repo_aliases: {old-app: app}\n",
    );
    writeFileSync(ledgerPath, select("app"));
    writeFileSync(
      usageArchive,
      `${select("app", { repo: "old-app" }).trimEnd().slice(0, -1)},"score":NaN}\n`,
    );
    const env: Record<string, string> = {
      PATH: process.env.PATH ?? "",
      HOME: box,
      AGENT_ORCHESTRATION_ASSETS: assetsPath,
      LANG: "C.UTF-8",
      ...(process.env.TZ === undefined ? {} : { TZ: process.env.TZ }),
    };
    const actual = runLedgerCommand("ledger-check", ["--migrate"], { cwd: box, assetsPath, env });
    assert.equal(actual.status, "defer", JSON.stringify(actual));
    assert.equal(existsSync(join(box, `ledger.jsonl${LEDGER_LOCK}`)), false);
    assert.equal(existsSync(join(box, `ledger.jsonl.usage.jsonl${LEDGER_LOCK}`)), false);
    const py = spawnSync("python3", [orch.pathname, "ledger-check", "--migrate"], {
      cwd: box,
      env,
      encoding: "utf8",
      timeout: 10_000,
    });
    assert.ifError(py.error);
    assert.equal(py.status, 0, py.stderr);
    assert.equal(py.stdout.startsWith("migrated: 1 row(s)\n"), true, py.stdout);
    assert.equal(readFileSync(usageArchive, "utf8").includes('"repo":"app"'), true);
  } finally {
    rmSync(box, { recursive: true, force: true });
  }
});

await test("R1: ledger-check --migrate in read-only directory with rotation enabled defers before lock probe", () => {
  const box = mkdtempSync(join(tmpdir(), "ledger-migrate-r1-ro-rot-"));
  try {
    const assetsPath = join(box, "assets.yaml");
    const ledgerPath = join(box, "ledger.jsonl");
    const mainLock = join(box, `ledger.jsonl${LEDGER_LOCK}`);
    const usageLock = join(box, `ledger.jsonl.usage.jsonl${LEDGER_LOCK}`);
    writeFileSync(
      assetsPath,
      "version: 1\npreferences:\n  ledger:\n    rotate_bytes: 10000\n    repo_aliases: {old-app: app}\n",
    );
    writeFileSync(ledgerPath, select("app"));
    // Plain 0600 corrupt lock: passes requirePlainLock, so requireFreeLock would report
    // "ledger lock is damaged or busy" if it ran before requireWritableDir.
    writeFileSync(mainLock, "garbage".repeat(100));
    chmodSync(mainLock, 0o600);
    holdLockDb(usageLock).release();
    chmodSync(box, 0o555);
    const before = tree(box);
    const stamps = times(box);
    const env: Record<string, string> = {
      PATH: process.env.PATH ?? "",
      HOME: box,
      AGENT_ORCHESTRATION_ASSETS: assetsPath,
      LANG: "C.UTF-8",
      ...(process.env.TZ === undefined ? {} : { TZ: process.env.TZ }),
    };
    const actual = runLedgerCommand("ledger-check", ["--migrate"], { cwd: box, assetsPath, env });
    assert.deepEqual(actual, { status: "defer", reason: "ledger directory is not writable" });
    assert.deepEqual(tree(box), before, "the port must not write in a read-only directory");
    assert.deepEqual(times(box), stamps, "the port must not touch files in a read-only directory");
    const py = spawnSync("python3", ["-I", "-B", orch.pathname, "ledger-check", "--migrate"], {
      cwd: box,
      env,
      encoding: "utf8",
      timeout: 10_000,
    });
    assert.ifError(py.error);
    assert.equal(py.status, 1, py.stdout);
    assert.equal(py.stdout.includes("Permission denied"), true, py.stdout);
  } finally {
    chmodSync(box, 0o700);
    rmSync(box, { recursive: true, force: true });
  }
});

await test("R1 (round 1): ledger-check --migrate in read-only directory defers with zero writes", () => {
  const box = mkdtempSync(join(tmpdir(), "ledger-migrate-r1-ro-"));
  try {
    const assetsPath = join(box, "assets.yaml");
    const ledgerPath = join(box, "ledger.jsonl");
    const mainLock = join(box, `ledger.jsonl${LEDGER_LOCK}`);
    const usageLock = join(box, `ledger.jsonl.usage.jsonl${LEDGER_LOCK}`);
    writeFileSync(
      assetsPath,
      "version: 1\npreferences:\n  ledger:\n    rotate_bytes: 0\n    repo_aliases: {old-app: app}\n",
    );
    writeFileSync(ledgerPath, select("app"));
    holdLockDb(mainLock).release();
    holdLockDb(usageLock).release();
    chmodSync(box, 0o555);
    const before = tree(box);
    const stamps = times(box);
    const env: Record<string, string> = {
      PATH: process.env.PATH ?? "",
      HOME: box,
      AGENT_ORCHESTRATION_ASSETS: assetsPath,
      LANG: "C.UTF-8",
      ...(process.env.TZ === undefined ? {} : { TZ: process.env.TZ }),
    };
    const actual = runLedgerCommand("ledger-check", ["--migrate"], { cwd: box, assetsPath, env });
    assert.equal(actual.status, "defer", JSON.stringify(actual));
    assert.deepEqual(tree(box), before, "the port must not write in a read-only directory");
    assert.deepEqual(times(box), stamps, "the port must not touch files in a read-only directory");
    const py = spawnSync("python3", ["-I", "-B", orch.pathname, "ledger-check", "--migrate"], {
      cwd: box,
      env,
      encoding: "utf8",
      timeout: 10_000,
    });
    assert.ifError(py.error);
    assert.equal(py.status, 1, py.stdout);
    assert.equal(py.stdout.includes("Permission denied"), true, py.stdout);
  } finally {
    chmodSync(box, 0o700);
    rmSync(box, { recursive: true, force: true });
  }
});

await test("R2: ledger-check --migrate migrates alias row appended between preflight and lock", (t) => {
  const box = mkdtempSync(join(tmpdir(), "ledger-migrate-r2-race-"));
  try {
    const assetsPath = join(box, "assets.yaml");
    const ledgerPath = join(box, "ledger.jsonl");
    const mainLock = join(box, `ledger.jsonl${LEDGER_LOCK}`);
    const usageLock = join(box, `ledger.jsonl.usage.jsonl${LEDGER_LOCK}`);
    writeFileSync(
      assetsPath,
      "version: 1\npreferences:\n  ledger:\n    rotate_bytes: 0\n    repo_aliases: {old-app: app}\n",
    );
    writeFileSync(ledgerPath, select("PR-1"));
    holdLockDb(mainLock).release();
    holdLockDb(usageLock).release();
    const env: Record<string, string> = {
      PATH: process.env.PATH ?? "",
      HOME: box,
      AGENT_ORCHESTRATION_ASSETS: assetsPath,
      LANG: "C.UTF-8",
      ...(process.env.TZ === undefined ? {} : { TZ: process.env.TZ }),
    };
    const exec = Object.getOwnPropertyDescriptor(DatabaseSync.prototype, "exec")
      ?.value as DatabaseSync["exec"];
    let injected = false;
    const hook = t.mock.method(
      DatabaseSync.prototype,
      "exec",
      function (this: DatabaseSync, statement: string) {
        exec.call(this, statement);
        if (!injected && statement === "BEGIN IMMEDIATE") {
          injected = true;
          writeFileSync(ledgerPath, select("PR-1") + select("PR-2", { repo: "old-app" }));
        }
      },
    );
    let actual: ReturnType<typeof runLedgerCommand>;
    try {
      actual = runLedgerCommand("ledger-check", ["--migrate"], { cwd: box, assetsPath, env });
    } finally {
      hook.mock.restore();
    }
    assert.equal(injected, true, "lock acquisition hook must have fired");
    assert.equal(actual.status, "handled", JSON.stringify(actual));
    assert.equal(actual.exitCode, 0, JSON.stringify(actual));
    assert.equal(actual.stdout.startsWith("migrated: 1 row(s)\n"), true, actual.stdout);
    assert.equal(actual.stderr, "");
    const rewritten = readFileSync(ledgerPath, "utf8");
    assert.equal(rewritten.includes('"repo":"old-app"'), false, rewritten);
    assert.equal(rewritten, select("PR-1") + select("PR-2", { repo: "app" }));
    assert.equal(
      readdirSync(box).some((entry) => entry.startsWith(".orch-")),
      false,
      "no temporary migration file should remain",
    );
  } finally {
    rmSync(box, { recursive: true, force: true });
  }
});
