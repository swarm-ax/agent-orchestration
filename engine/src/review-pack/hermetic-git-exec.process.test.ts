// No config key or environment variable makes a hermetic git call start a program (#1506
// round 3). Every key from `git help --config` is set to a witness program in turn; a cell fails
// if the witness runs or if Git's trace2 log records any child process. Environment variables and
// config sources get the same check, and trace variables must not write their files.
import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import { after, test } from "node:test";

import { pythonRegex } from "../parity/regex.ts";
import { hermeticRange } from "./hermetic-git.ts";

type Env = Record<string, string | undefined>;

const root = mkdtempSync(join(tmpdir(), "ao-hermetic-exec-"));
after(() => rmSync(root, { recursive: true, force: true }));
const fixtureEnv: Env = {
  ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_"))),
  HOME: join(root, "fixture-home"),
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
};
function run(cwd: string, ...args: string[]): string {
  const identity = ["-c", "user.name=T", "-c", "user.email=t@example.com"];
  const options = ["-c", "commit.gpgSign=false", "-c", "core.hooksPath=/dev/null"];
  const result = spawnSync("git", [...identity, ...options, ...args], {
    cwd,
    env: fixtureEnv,
    encoding: "utf8",
  });
  assert.equal(result.status, 0, `git ${args.join(" ")}: ${result.stderr}`);
  return result.stdout.trim();
}
function executable(path: string, body: string): string {
  writeFileSync(path, `#!/bin/sh\n${body}\n`);
  chmodSync(path, 0o755);
  return path;
}

// The witness logs every run. A `git` on PATH records Git's own child processes (trace2).
const ran = join(root, "witness.log");
const witness = executable(join(root, "witness"), `echo "$0 $*" >> '${ran}'\nexit 0`);
const children = join(root, "trace2.json");
const real = spawnSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).stdout.trim();
const trap = join(root, "trap");
mkdirSync(trap);
executable(join(trap, "git"), `GIT_TRACE2_EVENT='${children}' exec '${real}' "$@"`);
const hooks = join(root, "hooks");
mkdirSync(hooks);
for (const hook of ["post-index-change", "reference-transaction", "post-checkout", "pre-commit"])
  cpSync(witness, join(hooks, hook));

// Base and head differ by one text file; the work tree, the index and info/attributes exist.
const repo = join(root, "repo");
mkdirSync(repo);
run(repo, "init", "-q");
run(repo, "commit", "-q", "--allow-empty", "-m", "base");
const base = run(repo, "rev-parse", "HEAD");
writeFileSync(join(repo, "notes.txt"), "hello\n");
writeFileSync(join(repo, ".gitattributes"), "* diff=x filter=x merge=x\n");
run(repo, "add", "-A");
run(repo, "commit", "-q", "-m", "head");
const head = run(repo, "rev-parse", "HEAD");
const notes = run(repo, "rev-parse", `${head}:notes.txt`);
writeFileSync(join(repo, ".git", "info", "attributes"), "* filter=x merge=x\n");
const knobs = join(root, "knob.config");
writeFileSync(knobs, "");
run(repo, "config", "include.path", knobs);

function outcome(cwd: string, env: Env): string {
  try {
    const range = hermeticRange(base, head, { cwd, env });
    const { headTree, baseTree } = range.trees();
    const present = [...range.blobsPresent([notes])];
    const listed = [range.numstat(), headTree, baseTree].map((bytes) => Buffer.from(bytes));
    return [range.patch(), ...listed.map((bytes) => bytes.toString("latin1")), ...present].join("");
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}
/** Runs the hermetic calls; fails if the witness ran or git started any child process. */
function spawned(cwd: string, env: Env = {}): string {
  rmSync(ran, { force: true });
  rmSync(children, { force: true });
  const got = outcome(cwd, { PATH: `${trap}:${process.env.PATH ?? ""}`, ...env });
  const starts = existsSync(children)
    ? readFileSync(children, "utf8")
        .split("\n")
        .filter((line) => line.includes('"event":"child_start"'))
    : [];
  assert.deepEqual(existsSync(ran) ? readFileSync(ran, "utf8") : "", "", got);
  assert.deepEqual(starts, [], got);
  return got;
}
const plain = spawned(repo);

void test("the plain fixture reads the range and starts nothing", () => {
  assert.ok(plain.includes("+hello"), plain);
  assert.ok(plain.includes("1\t0\tnotes.txt\0"), plain);
});

function configText(key: string, value: string): string {
  const parts = key.split(".");
  const name = parts.pop() ?? "";
  const [section = "", ...sub] = parts;
  const header = sub.length === 0 ? `[${section}]` : `[${section} "${sub.join(".")}"]`;
  return `${header}\n\t${name} = ${value}\n`;
}
const commands = [
  "version",
  "merge-base",
  "diff-tree",
  "rev-parse",
  "check-attr",
  "ls-tree",
  "cat-file",
];
const placeholder = pythonRegex("<[^>]+>");
const cells = run(repo, "help", "--config")
  .split("\n")
  .filter((key) => key.includes("."))
  .flatMap((key): [string, string][] =>
    key.startsWith("alias.")
      ? commands.map((command) => [`alias.${command}`, `!${witness}`])
      : key.includes("<cmd>")
        ? commands.map((command) => [key.replace("<cmd>", command), witness])
        : [[key.split(placeholder).join("x"), witness]],
  )
  .filter(([key]) => !key.includes("*"))
  .concat([
    ["core.fsmonitor", "true"],
    ["core.hooksPath", hooks],
    ["diff.default.command", witness],
    ["diff.default.textconv", witness],
  ]);

void test("no key in git help --config makes a hermetic call start a program", async (t) => {
  assert.ok(cells.length > 800, `only ${cells.length} keys`);
  try {
    for (const [key, value] of cells)
      await t.test(`${key}=${value === witness ? "<witness>" : value}`, () => {
        writeFileSync(knobs, configText(key, value));
        spawned(repo);
      });
  } finally {
    writeFileSync(knobs, "");
  }
});

const fsmonitor = configText("core.fsmonitor", witness);
const hostile = join(root, "fsmonitor.config");
writeFileSync(hostile, fsmonitor);
const local = (key: string) => (copy: string) => {
  run(copy, "config", "--add", key, hostile);
  return {};
};
const sources: [string, (copy: string) => Env][] = [
  ["include.path", local("include.path")],
  ["includeIf.gitdir", local("includeIf.gitdir:**.path")],
  ["includeIf.onbranch", local("includeIf.onbranch:**.path")],
  [
    "config.worktree",
    (copy) => {
      run(copy, "config", "extensions.worktreeConfig", "true");
      run(copy, "config", "--worktree", "core.fsmonitor", witness);
      return {};
    },
  ],
  ["caller HOME", () => ({ HOME: join(root, "hostile-home") })],
  ["caller XDG_CONFIG_HOME", () => ({ XDG_CONFIG_HOME: join(root, "hostile-home", ".config") })],
  ["GIT_CONFIG_GLOBAL", () => ({ GIT_CONFIG_GLOBAL: hostile })],
  ["GIT_CONFIG_SYSTEM", () => ({ GIT_CONFIG_SYSTEM: hostile, GIT_CONFIG_NOSYSTEM: "0" })],
  [
    "GIT_CONFIG_COUNT",
    () => ({
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: "core.fsmonitor",
      GIT_CONFIG_VALUE_0: witness,
    }),
  ],
  ["GIT_CONFIG_PARAMETERS", () => ({ GIT_CONFIG_PARAMETERS: `'core.fsmonitor'='${witness}'` })],
];
mkdirSync(join(root, "hostile-home", ".config", "git"), { recursive: true });
writeFileSync(join(root, "hostile-home", ".gitconfig"), fsmonitor);
writeFileSync(join(root, "hostile-home", ".config", "git", "config"), fsmonitor);

void test("core.fsmonitor from any config source starts nothing", async (t) => {
  let copies = 0;
  for (const [name, setup] of sources)
    await t.test(name, () => {
      const copy = join(root, `source-${copies++}`);
      cpSync(repo, copy, { recursive: true });
      spawned(copy, setup(copy));
    });
});

const commandVariables = `GIT_EXTERNAL_DIFF GIT_PAGER PAGER GIT_EDITOR EDITOR VISUAL
GIT_SEQUENCE_EDITOR GIT_SSH GIT_SSH_COMMAND GIT_ASKPASS SSH_ASKPASS GIT_PROXY_COMMAND`.split(
  pythonRegex(String.raw`\s+`),
);
const traceVariables = `GIT_TRACE GIT_TRACE2 GIT_TRACE2_EVENT GIT_TRACE2_PERF GIT_TRACE_PACKET
GIT_TRACE_PERFORMANCE GIT_TRACE_SETUP GIT_TRACE_PACK_ACCESS GIT_TRACE_REFS GIT_TRACE_FSMONITOR
GIT_TRACE_CURL GIT_TRACE_SHALLOW`.split(pythonRegex(String.raw`\s+`));

void test("caller variables that name a program or a trace file start and write nothing", async (t) => {
  for (const name of commandVariables)
    await t.test(name, () => assert.equal(spawned(repo, { [name]: witness }), plain));
  for (const name of traceVariables)
    await t.test(name, () => {
      const file = join(root, `trace-${name}`);
      assert.equal(spawned(repo, { [name]: file }), plain);
      assert.equal(existsSync(file), false, name);
    });
});

void test("a corrupt index changes nothing: the hermetic calls never read it", () => {
  const copy = join(root, "corrupt-index");
  cpSync(repo, copy, { recursive: true });
  writeFileSync(join(copy, ".git", "index"), "garbage");
  assert.equal(spawned(copy), plain);
});
