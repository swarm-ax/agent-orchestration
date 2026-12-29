import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";

import { testCliEntry } from "../../tooling/test-cli-entry.ts";
import { pythonRegex } from "../parity/regex.ts";
import { openStateStore, recordPrLineage } from "../state-store/entry.ts";

const cli = testCliEntry();
const entry = new URL("../state-store/entry.ts", import.meta.url).href;
// The CLI flags' control rule: report text never carries one of these raw.
const control = pythonRegex(String.raw`[\x00-\x1f\x7f-\x9f\u2028\u2029]`);

// `dir` and every entry under it with its mode, size and change times: any write shows here.
const tree = (dir: string) =>
  [".", ...readdirSync(dir, { recursive: true, encoding: "utf8" }).sort()].map((name) => {
    const stat = lstatSync(join(dir, name), { bigint: true });
    return `${name} ${stat.mode} ${stat.size} ${stat.mtimeNs} ${stat.ctimeNs}`;
  });

function repository(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "orch-review-pack-state-db-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const cwd = join(root, "repo");
  mkdirSync(cwd);
  const git = (...args: string[]) => {
    const result = spawnSync(
      "git",
      [
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@example.com",
        "-c",
        "commit.gpgsign=false",
      ].concat(["-c", "core.hooksPath=/dev/null", ...args]),
      { cwd, encoding: "utf8" },
    );
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  const write = (path: string, contents: string) => {
    mkdirSync(dirname(join(cwd, path)), { recursive: true });
    writeFileSync(join(cwd, path), contents);
  };
  const commit = (message: string) => {
    git("add", "-A");
    git("commit", "--allow-empty", "-m", message);
    return git("rev-parse", "HEAD");
  };
  const setupEnv: NodeJS.ProcessEnv = {
    ...process.env,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
  };
  delete setupEnv["GIT_DIR"];
  delete setupEnv["GIT_WORK_TREE"];
  delete setupEnv["GIT_COMMON_DIR"];
  delete setupEnv["GIT_INDEX_FILE"];
  const initRes = spawnSync(
    "git",
    ["-c", "maintenance.auto=false", "-c", "gc.auto=0", "init", "-q", "--template=", cwd],
    { env: setupEnv, encoding: "utf8" },
  );
  assert.equal(initRes.status, 0, initRes.stderr);
  assert.equal(
    spawnSync("git", ["-C", cwd, "config", "--local", "maintenance.auto", "false"], {
      env: setupEnv,
      encoding: "utf8",
    }).status,
    0,
  );
  assert.equal(
    spawnSync("git", ["-C", cwd, "config", "--local", "gc.auto", "0"], {
      env: setupEnv,
      encoding: "utf8",
    }).status,
    0,
  );
  return { cwd, write, commit, stateDb: join(root, "state.sqlite") };
}

const env = () => {
  const { AO_NO_DAEMON: _daemon, AO_ENGINE: _engine, ...rest } = process.env;
  return rest;
};

function pack(cwd: string, ...args: string[]) {
  // The timeout turns a blocking open (a FIFO --state-db) into a fast failure, not a hung run.
  const result = spawnSync(process.execPath, [cli, "review-pack", ...args], {
    cwd,
    encoding: "utf8",
    env: env(),
    timeout: 30_000,
  });
  return { ...result, json: () => JSON.parse(result.stdout) as { lineage?: Section } };
}

type Section = {
  status: string;
  reason?: string;
  action?: string;
  parentPrRef?: string | null;
  parentProdLoc?: number | null;
};

void test("review-pack lineage opens the real --state-db path only when it is a regular file", (t) => {
  const { cwd, write, commit, stateDb } = repository(t);
  const base = commit("base");
  write("src/example.ts", "export const value = 1;\n");
  const head = commit("head");
  openStateStore(stateDb, { nowMs: 1 }).close();
  const root = dirname(stateDb);
  // mkfifo is POSIX and ships with every supported platform (Linux and macOS).
  const fifo = join(root, "state.fifo");
  const made = spawnSync("mkfifo", [fifo], { encoding: "utf8" });
  assert.equal(made.status, 0, made.stderr);
  const link = join(root, "link.sqlite");
  symlinkSync(stateDb, link);
  symlinkSync("loop.sqlite", join(root, "loop.sqlite"));
  // The filesystem resolves `dir/..` to `other/`, not to the lexical parent `root/`.
  mkdirSync(join(root, "other", "nested"), { recursive: true });
  symlinkSync(join(root, "other", "nested"), join(root, "dir"));
  const other = openStateStore(join(root, "other", "state.sqlite"), { nowMs: 1 });
  recordPrLineage(other, {
    repo: "owner/repo",
    lineageId: "owner/repo#2",
    closedHeadSha: base,
    nowMs: 2,
    prRef: "2",
    depth: 0,
    prodFiles: ["src/example.ts"],
    prodLoc: 1,
    linkedIssues: ["617"],
  });
  other.close();
  // A file is not a directory, so `db-link.sqlite/..` and `state.sqlite/` fail as stat does.
  symlinkSync(join(root, "other", "state.sqlite"), join(root, "db-link.sqlite"));
  const notDirectory = [
    "../db-link.sqlite/../state.sqlite",
    `${root}/db-link.sqlite/../state.sqlite`,
    "../state.sqlite/",
    `${stateDb}/`,
  ];
  const flags = ["--base", base, "--head", head, "--repo", "owner/repo", "--pr", "8"];
  const lineage = (path: string, ...extra: string[]) => {
    const result = pack(cwd, ...flags, ...extra, "--state-db", path, "--sieve-only", "--json");
    assert.equal(result.status, 0, `${path}: ${String(result.signal)} ${result.stderr}`);
    const section = result.json().lineage;
    assert.ok(section, path);
    return section;
  };
  for (const path of [fifo, join(cwd, "src")]) {
    const section = lineage(path);
    assert.equal(section.status, "unavailable", path);
    assert.equal(section.reason, "state-db is not a regular file", path);
    assert.match(section.action ?? "", pythonRegex(String.raw`--state-db`), path);
  }
  // SQLite would treat `file:` URIs and `:memory:` specially; here they are plain relative paths.
  const missing = [`file:${fifo}`, `FILE:${fifo}`, `file:${stateDb}`, ":memory:", "missing.sqlite"];
  for (const path of [
    ...missing,
    ...notDirectory,
    "../missing/../state.sqlite",
    "../loop.sqlite",
  ]) {
    const section = lineage(path);
    assert.equal(section.status, "unavailable", path);
    assert.match(section.reason ?? "", pythonRegex(String.raw`^state store unreadable`), path);
  }
  const odd = join(root, "state?x#y%2e z.sqlite");
  openStateStore(odd, { nowMs: 1 }).close();
  openStateStore(join(cwd, "file:lit.sqlite"), { nowMs: 1 }).close();
  for (const path of [link, "../state.sqlite", odd, "../state?x#y%2e z.sqlite", "file:lit.sqlite"])
    assert.equal(lineage(path).status, "inferred", path);
  assert.equal(lineage(stateDb, "--linked-issue", "617").parentPrRef, null);
  for (const path of ["../dir/../state.sqlite", `${root}/dir/../state.sqlite`])
    assert.equal(lineage(path, "--linked-issue", "617").parentPrRef, "2", path);
});

void test("review-pack lineage refuses a --state-db path that is not valid UTF-8", (t) => {
  const { cwd, write, commit, stateDb } = repository(t);
  const base = commit("base");
  write("src/example.ts", "export const value = 1;\n");
  const head = commit("head");
  const root = Buffer.from(`${dirname(stateDb)}/`);
  const latin1 = Buffer.from("caf\xe9", "latin1");
  try {
    mkdirSync(Buffer.concat([root, latin1]));
  } catch (error) {
    // UTF-8-only filesystems (APFS) refuse the name, so no such path can reach --state-db there.
    assert.equal((error as NodeJS.ErrnoException).code, "EILSEQ");
    return;
  }
  // The store is in `caf\xe9/`; a lossy UTF-8 decode names the decoy store in `caf\uFFFD/`.
  openStateStore(stateDb, { nowMs: 1 }).close();
  renameSync(stateDb, Buffer.concat([root, latin1, Buffer.from("/state.sqlite")]));
  mkdirSync(join(dirname(stateDb), "caf\uFFFD"));
  openStateStore(join(dirname(stateDb), "caf\uFFFD", "state.sqlite"), { nowMs: 1 }).close();
  symlinkSync(
    Buffer.concat([latin1, Buffer.from("/state.sqlite")]),
    join(dirname(stateDb), "legacy-link.sqlite"),
  );
  const flags = ["--base", base, "--head", head, "--repo", "owner/repo", "--pr", "8"];
  const link = pack(cwd, ...flags, "--state-db", "../legacy-link.sqlite", "--sieve-only");
  // A shell passes the raw byte in argv, which Node decodes to U+FFFD.
  const argv = spawnSync(
    "/bin/sh",
    [
      "-c",
      `cli="$1"; shift; exec "$0" "$cli" review-pack "$@" --state-db "$(printf '../caf\\351/state.sqlite')"`,
      process.execPath,
      cli,
      ...flags,
      "--sieve-only",
    ],
    { cwd, encoding: "utf8", env: env(), timeout: 30_000 },
  );
  for (const [label, result] of [
    ["symlink", link],
    ["argv", argv],
  ] as const) {
    assert.equal(result.status, 0, `${label}: ${result.stderr}`);
    assert.match(result.stdout, pythonRegex(String.raw`Lineage unavailable: --state-db .*UTF-8`));
  }
});

// Stores whose only parent (PR 2, sharing issue 617) has a known LOC, and a reader that checks
// that `review-pack` leaves every listed directory as it found it.
function stores(t: TestContext) {
  const { cwd, write, commit, stateDb } = repository(t);
  const base = commit("base");
  write("src/example.ts", "export const value = 1;\n");
  const head = commit("head");
  const root = dirname(stateDb);
  const parent = (prodLoc: number) => ({
    repo: "owner/repo",
    lineageId: "owner/repo#2",
    closedHeadSha: base,
    nowMs: 2,
    prRef: "2",
    depth: 0,
    prodFiles: ["src/example.ts"],
    prodLoc,
    linkedIssues: ["617"],
  });
  const open = (name: string, prodLoc: number) => {
    mkdirSync(join(root, name));
    const path = join(root, name, "state.sqlite");
    const writer = openStateStore(path, { nowMs: 1 });
    recordPrLineage(writer, parent(prodLoc));
    return { path, writer };
  };
  const closed = (name: string, prodLoc: number) => {
    const { path, writer } = open(name, prodLoc);
    writer.close();
    return path;
  };
  // A writer killed after its commit leaves WAL frames and the -shm, with no process holding them.
  const killed = (name: string, prodLoc: number) => {
    mkdirSync(join(root, name));
    const path = join(root, name, "state.sqlite");
    const script = [
      `import { openStateStore, recordPrLineage } from ${JSON.stringify(entry)};`,
      `const store = openStateStore(${JSON.stringify(path)}, { nowMs: 1 });`,
      `recordPrLineage(store, ${JSON.stringify(parent(prodLoc))});`,
      `process.kill(process.pid, "SIGKILL");`,
    ].join("\n");
    const result = spawnSync(process.execPath, ["--input-type=module", "-e", script]);
    assert.equal(result.signal, "SIGKILL", String(result.stderr));
    assert.ok(statSync(`${path}-wal`).size > 0 && statSync(`${path}-shm`).isFile());
    return path;
  };
  const args = (path: string) =>
    [
      "--base",
      base,
      "--head",
      head,
      "--repo",
      "owner/repo",
      "--pr",
      "8",
      "--linked-issue",
      "617",
    ].concat(["--state-db", path, "--sieve-only", "--json"]);
  const read = (path: string, ...dirs: string[]) => {
    const before = dirs.map(tree);
    const result = pack(cwd, ...args(path));
    assert.equal(result.status, 0, `${path}: ${String(result.signal)} ${result.stderr}`);
    assert.deepEqual(dirs.map(tree), before, path);
    return result.json().lineage;
  };
  return { cwd, root, open, closed, killed, args, read };
}

void test("review-pack lineage creates and writes no file beside the state store and sees its WAL", (t) => {
  const { root, open, closed, killed, read } = stores(t);
  // A running daemon holds the store open, so its commit is only in the WAL.
  const live = open("live", 42);
  assert.equal(read(live.path, join(root, "live"))?.parentProdLoc, 42);
  live.writer.close();
  assert.equal(read(closed("closed", 3), join(root, "closed"))?.parentProdLoc, 3);
  const shared = closed("shared", 4);
  chmodSync(shared, 0o666);
  assert.equal(read(shared, join(root, "shared"))?.parentProdLoc, 4);
  const target = closed("target", 5);
  mkdirSync(join(root, "links"));
  symlinkSync(target, join(root, "links", "state.sqlite"));
  const link = read(join(root, "links", "state.sqlite"), join(root, "links"), join(root, "target"));
  assert.equal(link?.parentProdLoc, 5);
  // The WAL alone holds the commit: it is read directly, with no -shm.
  const orphan = killed("orphan", 6);
  rmSync(`${orphan}-shm`);
  assert.equal(read(orphan, join(root, "orphan"))?.parentProdLoc, 6);
  const readOnly = [closed("read-only", 7), killed("killed", 8)];
  for (const path of readOnly) chmodSync(dirname(path), 0o555);
  try {
    assert.deepEqual(
      readOnly.map((path) => read(path, dirname(path))?.parentProdLoc),
      [7, 8],
    );
  } finally {
    for (const path of readOnly) chmodSync(dirname(path), 0o755);
  }
});

void test("review-pack lineage reads the store and its WAL only as regular files with one link", (t) => {
  const { root, open, closed, killed, read } = stores(t);
  const dir = (path: string) => dirname(path);
  // A bound UNIX socket stays on disk after its process exits.
  const socket = (path: string) => {
    const code = "import socket, sys; socket.socket(socket.AF_UNIX).bind(sys.argv[1])";
    assert.equal(spawnSync("python3", ["-c", code, path]).status, 0);
  };
  // Unavailable rows: the reason names the entry that was refused, and nothing is created or waits.
  const refused = (path: string, pattern: string) => {
    const section = read(path, dir(path));
    assert.equal(section?.status, "unavailable", path);
    assert.match(section.reason ?? "", pythonRegex(pattern), path);
  };
  // A hard link to a live store would read the store without its WAL (alias-wal does not exist).
  const live = open("hard-link", 42);
  t.after(() => live.writer.close());
  linkSync(live.path, join(dir(live.path), "alias"));
  refused(join(dir(live.path), "alias"), "^state store unreadable: alias is not a regular file");
  refused(live.path, "^state store unreadable: state.sqlite is not a regular file");
  // -shm is never opened: a FIFO there does not block the read of the WAL.
  const fifoShm = killed("fifo-shm", 9);
  rmSync(`${fifoShm}-shm`);
  assert.equal(spawnSync("mkfifo", [`${fifoShm}-shm`]).status, 0);
  assert.equal(read(fifoShm, dir(fifoShm))?.parentProdLoc, 9);
  // Each other non-regular -wal: a FIFO, a socket, a directory, symlinks to a WAL and a device.
  const wal = (name: string, make: (path: string) => void) => () => {
    const path = closed(name, 3);
    make(`${path}-wal`);
    return path;
  };
  const rows: [() => string, string][] = [
    [
      wal("fifo-wal", (p) => {
        spawnSync("mkfifo", [p]);
      }),
      "state.sqlite-wal is not a regular",
    ],
    [wal("socket-wal", socket), "state.sqlite-wal is not a regular"],
    [
      wal("dir-wal", (p) => {
        mkdirSync(p);
      }),
      "state.sqlite-wal is not a regular",
    ],
    [wal("link-wal", (p) => symlinkSync(`${fifoShm}-wal`, p)), "state.sqlite-wal is not a regular"],
    [wal("device-wal", (p) => symlinkSync("/dev/null", p)), "state.sqlite-wal is not a regular"],
    [
      wal("huge-wal", (p) => {
        writeFileSync(p, "");
        truncateSync(p, 129 * 2 ** 20);
      }),
      "state.sqlite-wal is not a regular file with one link and at most 128 MiB",
    ],
    [
      () => {
        const path = closed("huge", 3);
        truncateSync(path, 129 * 2 ** 20);
        return path;
      },
      "state.sqlite is not a regular file with one link and at most 128 MiB",
    ],
    [
      () => {
        const path = closed("empty", 3);
        writeFileSync(path, "");
        return path;
      },
      "requires WAL mode",
    ],
  ];
  for (const [make, pattern] of rows) refused(make(), pattern);
  // An empty -wal holds no frames: the main file is the store.
  const emptyWal = closed("empty-wal", 5);
  writeFileSync(`${emptyWal}-wal`, "");
  assert.equal(read(emptyWal, dir(emptyWal))?.parentProdLoc, 5);
  // The main path itself: a socket and a device are not regular files either.
  socket(join(root, "main.socket"));
  symlinkSync("/dev/null", join(root, "device.sqlite"));
  for (const path of [join(root, "main.socket"), join(root, "device.sqlite")])
    assert.equal(read(path)?.reason, "state-db is not a regular file", path);
});

void test("review-pack lineage refuses a store that changes between its checks and its reads", (t) => {
  const { cwd, root, closed, killed, args } = stores(t);
  // A preload changes the store at one point of the read, as a concurrent writer or swap would.
  const preload = join(root, "race.mjs");
  writeFileSync(
    preload,
    [
      'import fs from "node:fs";',
      'import { syncBuiltinESMExports } from "node:module";',
      "const { AO_RACE: race, AO_RACE_DB: db, AO_RACE_OTHER: other } = process.env;",
      "const { openSync, readSync } = fs;",
      "const fds = new Map();",
      "let done = false;",
      "fs.openSync = (path, ...rest) => {",
      '  if (race === "swap" && path === db) fs.renameSync(other, db);',
      "  const fd = openSync(path, ...rest);",
      "  fds.set(fd, path);",
      "  return fd;",
      "};",
      "fs.readSync = (fd, ...rest) => {",
      "  if (!done && fds.get(fd) === db) {",
      "    done = true;",
      '    if (race === "checkpoint") fs.utimesSync(db, new Date(), new Date(Date.now() + 5000));',
      '    if (race === "restart") fs.writeSync(openSync(`${db}-wal`, "r+"), "salt", 16);',
      '    if (race === "created") fs.copyFileSync(other, `${db}-wal`);',
      '    if (race === "closed") fs.rmSync(`${db}-wal`);',
      "  }",
      "  return readSync(fd, ...rest);",
      "};",
      "syncBuiltinESMExports();",
    ].join("\n"),
  );
  const raced = (race: string, path: string, other = "") => {
    const db = realpathSync.native(path);
    const result = spawnSync(
      process.execPath,
      ["--import", preload, cli, "review-pack", ...args(path)],
      {
        cwd,
        encoding: "utf8",
        env: { ...env(), AO_RACE: race, AO_RACE_DB: db, AO_RACE_OTHER: other },
        timeout: 30_000,
      },
    );
    assert.equal(result.status, 0, `${race}: ${result.stderr}`);
    const section = (JSON.parse(result.stdout) as { lineage?: Section }).lineage;
    assert.equal(section?.status, "unavailable", `${race}: ${JSON.stringify(section)}`);
    return section.reason ?? "";
  };
  // Swapped for another valid store (LOC 99) between the check of the entry and its open.
  assert.match(
    raced("swap", closed("swap", 3), closed("other", 99)),
    pythonRegex("is not a regular"),
  );
  // A FIFO swapped in after the check: the open neither blocks nor reads it.
  const fifo = join(root, "swap.fifo");
  assert.equal(spawnSync("mkfifo", [fifo]).status, 0);
  assert.match(raced("swap", closed("swap-fifo", 3), fifo), pythonRegex("is not a regular"));
  const changed = pythonRegex("changed during the read");
  assert.match(raced("checkpoint", killed("checkpoint", 3)), changed);
  assert.match(raced("checkpoint", closed("checkpoint-no-wal", 3)), changed);
  assert.match(raced("restart", killed("restart", 3)), changed);
  assert.match(raced("created", closed("created", 3), `${killed("source", 4)}-wal`), changed);
  assert.match(raced("closed", killed("closed", 3)), changed);
});

void test("review-pack text escapes controls from Git paths and the state store, one bounded line each", (t) => {
  const { cwd, write, commit, stateDb } = repository(t);
  const base = commit("base");
  write("src/example.ts", "export const value = 1;\n");
  // The sieve names this path in its finding: a line feed and a terminal escape.
  write("src/x\nInjected: \x1b[31m.ts", "debugger;\n");
  const head = commit("head");
  const store = openStateStore(stateDb, { nowMs: 1 });
  t.after(() => store.close());
  recordPrLineage(store, {
    repo: "owner/repo",
    lineageId: "owner/repo#2",
    closedHeadSha: base,
    nowMs: 2,
    prRef: "2",
    depth: 0,
    prodFiles: ["src/example.ts"],
    prodLoc: 1,
    linkedIssues: ["617"],
  });
  const flags = [
    "--repo",
    "owner/repo",
    "--pr",
    "8",
    "--linked-issue",
    "617",
    "--state-db",
    stateDb,
  ];
  // A state store hands back any text: here line feeds, CR, NUL, escapes and a very long value.
  const text = (prRef: string, lineageId: string) => {
    store.db.prepare("UPDATE pr_lineage SET pr_ref = ?, lineage_id = ?").run(prRef, lineageId);
    const result = pack(cwd, "--base", base, "--head", head, ...flags, "--sieve-only");
    assert.equal(result.status, 1, result.stderr);
    const lines = result.stdout.trimEnd().split("\n");
    assert.equal(lines.length, 3, result.stdout);
    for (const line of lines)
      assert.ok(!control.test(line) && line.length <= 2001, JSON.stringify(line.slice(0, 200)));
    return lines;
  };
  const [, finding, forged] = text("1\nforged\r\0\x1b[2J\u2028\x85", "owner/repo#2\x1b]0;x\x07");
  assert.equal(
    finding,
    String.raw`blocker debug-leftover (src/x\u{a}Injected: \u{1b}[31m.ts:1): Remove debug code (debugger;).`,
  );
  assert.equal(
    forged,
    String.raw`Lineage owner/repo#2\u{1b}]0;x\u{7}: depth 1, epoch 0, 2 production LOC, 2 effective LOC (parent 1\u{a}forged\u{d}\u{0}\u{1b}[2J\u{2028}\u{85}, 1 LOC); first round v2 r1 with the Scope Ratchet.`,
  );
  const long = text("2", `owner/repo#${"x".repeat(100_000)}`)[2] ?? "";
  assert.ok(long.startsWith("Lineage owner/repo#xxx") && long.endsWith("x…"), long.slice(-20));
  // The bound holds for the escaped text: 2100 ESC characters print as 2000 characters at most.
  const escaped = text("2", "\x1b".repeat(2100))[2] ?? "";
  assert.ok(escaped.endsWith(String.raw`\u{1b}…`), escaped.slice(-20));
});
