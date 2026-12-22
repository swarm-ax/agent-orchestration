import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { fileURLToPath } from "node:url";

import { pythonRegex } from "../parity/regex.ts";
import { openStateStore, recordPrLineage } from "../state-store/entry.ts";

const cli = fileURLToPath(new URL("../cli.ts", import.meta.url));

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
  git("init", "-q");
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
