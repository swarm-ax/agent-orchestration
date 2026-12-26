// #617 CRA-5 redesign (decide once, act once): differential parity vs Python orch.py review-round
// and fail-closed defer tests covering all 8 rows of the redesign case table across
// nodeRoundPorts, nodeRoundCapPorts, and runReviewRoundCommand with port, git, and fd spies.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";

import { parseReviewRound } from "../shared/namespace.ts";
import { nodeRoundPorts, runReviewRound, type Row } from "./entry.ts";
import { nodeRoundCapPorts } from "./node-cap-ports.ts";
import { Defer } from "./report-text.ts";
import { runReviewRoundCommand } from "./review-round-cli.ts";

const ROOT = realpathSync(new URL("../../../../", import.meta.url).pathname);
const SCRIPTS = join(ROOT, "skills/agent-orchestration/scripts");
const NOW = "2026-12-25T10:00:00Z";
const BASE_ENV: Record<string, string> = {
  PATH: process.env.PATH ?? "/usr/bin:/bin",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
  LC_ALL: "C.UTF-8",
};
const COMMIT_ENV: Record<string, string> = {
  ...BASE_ENV,
  GIT_AUTHOR_NAME: "T",
  GIT_AUTHOR_EMAIL: "t@example.invalid",
  GIT_COMMITTER_NAME: "T",
  GIT_COMMITTER_EMAIL: "t@example.invalid",
};
const PY_ORACLE = `
import contextlib, io, json, os, sys
sys.path.insert(0, ${JSON.stringify(SCRIPTS)})
import orch
req = json.loads(sys.stdin.read())
os.chdir(req["cwd"])
os.environ.update(req["env"])
out, err = io.StringIO(), io.StringIO()
with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
    try: rc = orch.main(req["argv"])
    except SystemExit as e: rc = e.code if isinstance(e.code, int) else 1
sys.stdout.write(json.dumps({"rc": rc, "stdout": out.getvalue()}))
`;

type Case = {
  readonly name: string;
  readonly ref: string;
  readonly extra?: readonly string[];
  readonly assets?: string;
  readonly remote?: string;
  readonly omitRepoDir?: boolean;
  readonly seedRows?: readonly Row[];
  readonly assetsMode?: "mode000" | "dir" | "fifo" | "symlink-fifo" | "chardev" | "missing";
  readonly expectPort?: boolean;
  readonly allowRemoteRead?: boolean;
};

const ALIAS_DIRECT = "preferences:\n  ledger:\n    repo_aliases:\n      widget: widget-canon\n";
const ALIAS_REPO = "preferences:\n  ledger:\n    repo_aliases:\n      old-w: new-w\n";
const ALIAS_CHAIN =
  "preferences:\n  ledger:\n    repo_aliases:\n      widget: mid\n      mid: final\n";
const ALIAS_CYCLE =
  "preferences:\n  ledger:\n    repo_aliases:\n      widget: z-name\n      z-name: widget\n";
const ALIAS_ASTRAL = 'preferences:\n  ledger:\n    repo_aliases:\n      "w😀": widget\n';
const ALIAS_CAP_ASK = "preferences:\n  review:\n    on_cap: ask\n";

const PORT_CASES: readonly Case[] = [
  { name: "gh-match", ref: "github.com/acme/widget#42", allowRemoteRead: true },
  {
    name: "gh-match-alias",
    ref: "github.com/acme/widget#42",
    assets: ALIAS_DIRECT,
    allowRemoteRead: true,
  },
  {
    name: "gh-match-explicit-repo-alias",
    ref: "github.com/acme/widget#42",
    extra: ["--repo", "old-w"],
    assets: ALIAS_REPO,
    allowRemoteRead: true,
  },
  { name: "gh-upper-owner-repo", ref: "github.com/Acme/Widget#42", allowRemoteRead: true },
  { name: "gh-mismatch-remote", ref: "github.com/other/repo#42", allowRemoteRead: true },
  {
    name: "gh-mismatch-repo-flag",
    ref: "github.com/acme/widget#42",
    extra: ["--repo", "other-proj"],
    allowRemoteRead: true,
  },
  { name: "gh-other-host", ref: "other.org/acme/widget#42", allowRemoteRead: true },
  { name: "gh-whitespace-wrap", ref: "  github.com/acme/widget#42  ", allowRemoteRead: true },
  { name: "owner-repo-match", ref: "acme/widget#42", allowRemoteRead: true },
  {
    name: "owner-repo-with-repo-flag",
    ref: "acme/widget#42",
    extra: ["--repo", "other-proj"],
    allowRemoteRead: true,
  },
  { name: "hash-n", ref: "#42" },
  { name: "hash-n-repo", ref: "#42", extra: ["--repo", "other-proj"] },
  { name: "hash-n-alias", ref: "#42", extra: ["--repo", "old-w"], assets: ALIAS_REPO },
  { name: "hash-zero", ref: "#0" },
  { name: "hash-leading-zero", ref: "#007" },
  { name: "plain-alias", ref: "feat-x", assets: ALIAS_DIRECT },
  { name: "alias-chain", ref: "feat-x", assets: ALIAS_CHAIN },
  { name: "alias-cycle", ref: "feat-x", assets: ALIAS_CYCLE },
  { name: "plain-full", ref: "feat-x", extra: ["--full"] },
  { name: "missing-assets-parses-empty", ref: "feat-x", assetsMode: "missing" },
];

const DEFER_CASES: readonly Case[] = [
  // Row 1: #42, #007, PR-1, forge refs with --full (Python prints unverified-identity advisory)
  { name: "hash-n-full", ref: "#42", extra: ["--full"] },
  { name: "hash-leading-zero-full", ref: "#007", extra: ["--full"] },
  { name: "pr-n-full", ref: "PR-42", extra: ["--full"] },
  { name: "gh-match-full", ref: "github.com/acme/widget#42", extra: ["--full"] },
  { name: "gh-other-host-full", ref: "other.org/acme/widget#42", extra: ["--full"] },
  { name: "gh-mismatch-remote-full", ref: "github.com/other/repo#42", extra: ["--full"] },
  // Row 2: unusable --assets (mode 000, dir, FIFO, symlink to FIFO, char device)
  { name: "assets-mode000-local", ref: "feat-x", assetsMode: "mode000" },
  { name: "assets-mode000-forge", ref: "github.com/acme/widget#42", assetsMode: "mode000" },
  { name: "assets-dir-local", ref: "feat-x", assetsMode: "dir" },
  { name: "assets-fifo-local", ref: "feat-x", assetsMode: "fifo" },
  { name: "assets-fifo-forge", ref: "github.com/acme/widget#42", assetsMode: "fifo" },
  { name: "assets-symlink-fifo", ref: "feat-x", assetsMode: "symlink-fifo" },
  { name: "assets-chardev", ref: "feat-x", assetsMode: "chardev" },
  // Row 4: forge refs without --repo-dir
  { name: "gh-no-dir", ref: "github.com/acme/widget#42", omitRepoDir: true },
  { name: "owner-repo-no-dir", ref: "acme/widget#42", omitRepoDir: true },
  { name: "gh-git-suffix-no-dir", ref: "github.com/acme/widget.git#42", omitRepoDir: true },
  // Row 5 & 7: astral aliases and non-ASCII remotes on round and cap paths
  { name: "local-astral-alias", ref: "feat-x", assets: ALIAS_ASTRAL },
  { name: "gh-astral-alias", ref: "github.com/acme/widget#42", assets: ALIAS_ASTRAL },
  {
    name: "owner-repo-non-ascii-remote-self",
    ref: "Acme/widget#42",
    remote: "https://github.com/acme/w\u00e9b.git",
    allowRemoteRead: true,
  },
  {
    name: "owner-repo-non-ascii-remote-self-no-dir",
    ref: "Acme/widget#42",
    remote: "https://github.com/acme/w\u00e9b.git",
    omitRepoDir: true,
  },
  {
    name: "owner-repo-non-ascii-remote-cap",
    ref: "Acme/widget#42",
    remote: "https://github.com/acme/w\u00e9b.git",
    assets: ALIAS_CAP_ASK,
    extra: ["--cap"],
    allowRemoteRead: true,
    seedRows: [
      {
        event: "review-round",
        repo: "widget",
        ref: "Acme-widget#42",
        run_id: "r0",
        result: "findings",
      },
    ],
  },
  {
    name: "owner-repo-non-ascii-remote-cap-no-dir",
    ref: "Acme/widget#42",
    remote: "https://github.com/acme/w\u00e9b.git",
    assets: ALIAS_CAP_ASK,
    omitRepoDir: true,
    extra: ["--cap"],
    seedRows: [
      {
        event: "review-round",
        repo: "widget",
        ref: "Acme-widget#42",
        run_id: "r0",
        result: "findings",
      },
    ],
  },
  // Syntax defers
  { name: "gh-url-pr", ref: "https://github.com/acme/widget/pull/42" },
  { name: "gh-url-issue", ref: "https://github.com/acme/widget/issues/42" },
  { name: "gh-localhost-port", ref: "localhost:8080/acme/widget#42" },
  { name: "gh-leading-ufeff", ref: "\ufeffgithub.com/acme/widget#42" },
  { name: "gh-trailing-ufeff", ref: "github.com/acme/widget#42\ufeff" },
  { name: "gh-leading-zwsp", ref: "\u200bgithub.com/acme/widget#42" },
  { name: "gh-upper-host", ref: "GITHUB.COM/Acme/Widget#42" },
  { name: "gh-git-suffix", ref: "github.com/acme/widget.git#42" },
  { name: "gh-trailing-slash", ref: "github.com/acme/widget/#42" },
  { name: "gh-zero", ref: "github.com/acme/widget#0" },
  { name: "gh-leading-zero", ref: "github.com/acme/widget#007" },
  { name: "gh-huge-n", ref: `github.com/acme/widget#${"9".repeat(40)}` },
  { name: "hash-huge-n", ref: `#${"9".repeat(40)}` },
  { name: "whitespace-inner", ref: "github.com/acme/widget #42" },
  { name: "unicode", ref: "github.com/acme/w\u00e9b#42" },
  { name: "ctrl-char", ref: "github.com/acme/widget#42\x07" },
];

const TEMP = realpathSync(mkdtempSync(join(process.env.TMPDIR ?? "/tmp", "ao-cra5-")));
after(() => rmSync(TEMP, { recursive: true, force: true }));

let repoSeq = 0;
function makeRepo(remote = "https://github.com/acme/widget.git"): string {
  const cwd = join(
    TEMP,
    `repo-${remote === "https://github.com/acme/widget.git" ? "default" : repoSeq++}`,
  );
  if (existsSync(cwd)) return cwd;
  mkdirSync(cwd, { recursive: true });
  const git = (...args: string[]) => {
    const res = spawnSync("git", args, { cwd, env: COMMIT_ENV, encoding: "utf8" });
    assert.equal(res.status, 0, res.stderr);
  };
  git("init", "-b", "main");
  git("remote", "add", "origin", remote);
  writeFileSync(join(cwd, "AGENTS.md"), "## Orchestration\n- Repo-name: widget\n");
  writeFileSync(join(cwd, "a.txt"), "1\n");
  git("add", ".");
  git("commit", "-m", "base");
  return cwd;
}

let boxSeq = 0;
function makeGitSpy(dir: string): { pathEnv: string; readCalls: () => string[] } {
  const realGit = spawnSync("which", ["git"], { encoding: "utf8" }).stdout.trim();
  const binDir = join(dir, "spy-bin");
  const logFile = join(dir, "git.log");
  mkdirSync(binDir, { recursive: true });
  writeFileSync(logFile, "");
  const wrapper = join(binDir, "git");
  writeFileSync(
    wrapper,
    `#!/bin/sh\nprintf '%s\\n' "$*" >> ${JSON.stringify(logFile)}\nexec ${JSON.stringify(realGit)} "$@"\n`,
  );
  chmodSync(wrapper, 0o755);
  return {
    pathEnv: `${binDir}:${BASE_ENV.PATH}`,
    readCalls: () =>
      readFileSync(logFile, "utf8")
        .split("\n")
        .filter((l) => l !== ""),
  };
}

function makeAssets(box: string, mode?: Case["assetsMode"], text = ""): string {
  const cfg = join(box, "home/.config/agent-orchestration");
  const path = join(cfg, "assets.yaml");
  if (mode === "missing") return join(cfg, "missing.yaml");
  if (mode === "dir") return (mkdirSync(path, { recursive: true }), path);
  if (mode === "fifo") {
    assert.equal(spawnSync("mkfifo", [path]).status, 0);
    return path;
  }
  if (mode === "symlink-fifo") {
    const fifo = join(box, "target.fifo");
    assert.equal(spawnSync("mkfifo", [fifo]).status, 0);
    symlinkSync(fifo, path);
    return path;
  }
  if (mode === "chardev") return "/dev/null";
  writeFileSync(path, text);
  if (mode === "mode000") chmodSync(path, 0o000);
  return path;
}

function sandbox(c: Pick<Case, "assets" | "seedRows" | "assetsMode"> = {}) {
  const box = join(TEMP, `box-${boxSeq++}`);
  const home = join(box, "home");
  const cfg = join(home, ".config/agent-orchestration");
  mkdirSync(cfg, { recursive: true });
  const assets = makeAssets(box, c.assetsMode, c.assets ?? "");
  const [pyLedger, tsLedger] = [join(cfg, "py.jsonl"), join(cfg, "ts.jsonl")];
  const seed = (c.seedRows ?? []).map((r) => `${JSON.stringify(r)}\n`).join("");
  writeFileSync(pyLedger, seed);
  writeFileSync(tsLedger, seed);
  const spy = makeGitSpy(box);
  const env: Record<string, string> = {
    ...BASE_ENV,
    PATH: spy.pathEnv,
    HOME: home,
    XDG_STATE_HOME: join(home, "state"),
    AGENT_ORCHESTRATION_ASSETS: assets,
    AO_HOST_ID: "host-cra5",
    AO_LEDGER_INDEX: "0",
    AO_NO_DAEMON: "1",
    PYTHONDONTWRITEBYTECODE: "1",
  };
  return { env, assets, pyLedger, tsLedger, seed, gitCalls: spy.readCalls };
}

const readRows = (p: string): Row[] =>
  readFileSync(p, "utf8")
    .split("\n")
    .filter((l) => l !== "")
    .map((l) => {
      const { idempotency_key: _k, ...rest } = JSON.parse(l) as Row;
      return rest;
    });

type EngineResult = {
  readonly deferred: boolean;
  readonly rc: number;
  readonly stdout: string;
  readonly calls: string[];
  readonly reason: string;
};

function runEngine(
  cwd: string,
  argv: readonly string[],
  env: Record<string, string>,
  factory: typeof nodeRoundPorts = nodeRoundPorts,
): EngineResult {
  const out: string[] = [];
  const calls: string[] = [];
  const parsed = parseReviewRound(["review-round", ...argv], { cwd, home: env.HOME });
  if (parsed.status !== "ok")
    return { deferred: true, rc: -1, stdout: "", calls, reason: parsed.status };
  const base = factory(parsed.namespace, { env, cwd, print: (l) => out.push(l) });
  const ports: typeof base = {
    ...base,
    defaultAssets: () => (calls.push("defaultAssets"), base.defaultAssets()),
    defaultRepoDir: () => (calls.push("defaultRepoDir"), base.defaultRepoDir()),
    assets: (...args) => (calls.push("assets"), base.assets(...args)),
    target: (...args) => (calls.push("target"), base.target(...args)),
    range: (...args) => (calls.push("range"), base.range(...args)),
    logRepo: (...args) => (calls.push("logRepo"), base.logRepo(...args)),
    checkoutRepo: (...args) => (calls.push("checkoutRepo"), base.checkoutRepo(...args)),
    admissionHold: (...args) => (calls.push("admissionHold"), base.admissionHold(...args)),
    checkoutRef: (...args) => (calls.push("checkoutRef"), base.checkoutRef(...args)),
    record: (...args) => (calls.push("record"), base.record(...args)),
    finish: (...args) => (calls.push("finish"), base.finish(...args)),
    hold: (...args) => (calls.push("hold"), base.hold(...args)),
    lineage: (...args) => {
      calls.push("lineage");
      assert.ok(base.lineage !== undefined);
      return base.lineage(...args);
    },
    selection: (...args) => {
      calls.push("selection");
      assert.ok(base.selection !== undefined);
      return base.selection(...args);
    },
  };
  try {
    const rc = runReviewRound(parsed.namespace, ports);
    return { deferred: false, rc, stdout: out.map((l) => `${l}\n`).join(""), calls, reason: "" };
  } catch (error) {
    if (error instanceof Defer)
      return {
        deferred: true,
        rc: -1,
        stdout: out.map((l) => `${l}\n`).join(""),
        calls,
        reason: error.message,
      };
    throw error;
  }
}

function assertDeferredClean(
  name: string,
  res: EngineResult,
  argv: readonly string[],
  argvBefore: readonly string[],
  ledger: string,
  expectedLedger: string,
): void {
  assert.equal(res.deferred, true, `expected defer for ${name}, got rc=${res.rc}`);
  assert.equal(
    res.stdout,
    "",
    `expected empty stdout for ${name}, got ${JSON.stringify(res.stdout)}`,
  );
  assert.deepEqual(
    res.calls,
    [],
    `expected zero port calls for ${name}, got ${res.calls.join(",")}`,
  );
  assert.deepEqual(argv, argvBefore, `expected argv intact for ${name}`);
  assert.equal(
    readFileSync(ledger, "utf8"),
    expectedLedger,
    `expected ledger unchanged for ${name}`,
  );
  assert.equal(existsSync(`${ledger}.reviews.lock.sqlite`), false, `expected no lock for ${name}`);
}

function runPython(cwd: string, argv: readonly string[], env: Record<string, string>) {
  const py = spawnSync("python3", ["-B", "-c", PY_ORACLE], {
    input: JSON.stringify({ cwd, argv: ["review-round", ...argv], env }),
    encoding: "utf8",
    timeout: 30_000,
    env: { ...BASE_ENV, PYTHONDONTWRITEBYTECODE: "1" },
  });
  assert.equal(py.status, 0, py.stderr);
  return JSON.parse(py.stdout) as { rc: number; stdout: string };
}

const baseArgv = (c: Case, cwd: string, ledger: string, assets?: string): string[] => {
  const isCap = c.extra?.includes("--cap") === true;
  return [
    "--ref",
    c.ref,
    ...(isCap ? [] : ["--self", "--run-id", "r1", "--now", NOW]),
    ...(c.omitRepoDir === true ? [] : ["--repo-dir", cwd]),
    ...(assets === undefined ? [] : ["--assets", assets]),
    "--ledger",
    ledger,
    ...(c.extra ?? []),
  ];
};

function gitSubcommand(line: string): string {
  const parts = line.trim().split(" ");
  let i = 0;
  while (i < parts.length) {
    const p = parts[i] ?? "";
    if (p === "-c" || p === "-C") i += 2;
    else if (p.startsWith("--no-") || p.startsWith("--git-dir=") || p.startsWith("--work-tree="))
      i += 1;
    else return parts.slice(i).join(" ");
  }
  return "";
}
for (const c of PORT_CASES) {
  void test(`port: ${c.name} matches Python stdout, exit code, and ledger row (<=1 git remote)`, () => {
    const cwd = makeRepo(c.remote);
    const { env, assets, pyLedger, tsLedger, gitCalls } = sandbox(c);
    const py = runPython(cwd, baseArgv(c, cwd, pyLedger, assets), {
      ...env,
      PATH: BASE_ENV.PATH ?? "/usr/bin:/bin",
    });
    const ts = runEngine(cwd, baseArgv(c, cwd, tsLedger, assets), env, nodeRoundCapPorts);
    assert.equal(ts.deferred, false, `engine deferred (${ts.reason})`);
    assert.equal(ts.rc, py.rc);
    assert.equal(ts.stdout.replaceAll(tsLedger, "<L>"), py.stdout.replaceAll(pyLedger, "<L>"));
    assert.deepEqual(readRows(tsLedger), readRows(pyLedger));
    const remoteListings = gitCalls().filter((line) => gitSubcommand(line) === "remote");
    assert.ok(
      remoteListings.length <= 1,
      `expected <=1 git remote call, got ${remoteListings.length}: ${gitCalls().join(" | ")}`,
    );
  });
}

for (const c of DEFER_CASES) {
  void test(`defer: ${c.name} defers cleanly on nodeRoundPorts, nodeRoundCapPorts, and CLI`, () => {
    const cwd = makeRepo(c.remote);
    const allowRemote = c.allowRemoteRead === true && c.omitRepoDir !== true;
    const assertGit = (label: string, calls: readonly string[]) => {
      if (allowRemote) {
        assert.ok(
          calls.every((line) => !line.includes("rev-parse")),
          `unexpected rev-parse for ${label}: ${calls.join(" | ")}`,
        );
      } else {
        assert.deepEqual(
          calls,
          [],
          `expected zero git spawns for ${label}, got ${calls.join(" | ")}`,
        );
      }
    };
    if (c.extra?.includes("--cap") === true) {
      const { env, assets, tsLedger } = sandbox(c);
      const parsed = parseReviewRound(["review-round", ...baseArgv(c, cwd, tsLedger, assets)], {
        cwd,
        home: env.HOME,
      });
      assert.equal(
        parsed.status,
        "ok",
        `expected --cap case ${c.name} to parse, got ${parsed.status}`,
      );
    }
    for (const [label, factory] of [
      ["nodeRoundPorts", nodeRoundPorts],
      ["nodeRoundCapPorts", nodeRoundCapPorts],
    ] as const) {
      const { env, assets, tsLedger, seed, gitCalls } = sandbox(c);
      const argv = baseArgv(c, cwd, tsLedger, assets);
      const argvBefore = [...argv];
      const ts = runEngine(cwd, argv, env, factory);
      assertDeferredClean(`${c.name} (${label})`, ts, argv, argvBefore, tsLedger, seed);
      assertGit(`${c.name} (${label})`, gitCalls());
    }
    const { env, assets, tsLedger, seed, gitCalls } = sandbox(c);
    const argv = baseArgv(c, cwd, tsLedger, assets);
    const argvBefore = [...argv];
    const cli = runReviewRoundCommand(argv, { cwd, env, home: env.HOME });
    assert.equal(cli.status, "defer", `CLI did not defer for ${c.name}: ${JSON.stringify(cli)}`);
    assert.deepEqual(argv, argvBefore, `CLI mutated argv for ${c.name}`);
    assert.equal(readFileSync(tsLedger, "utf8"), seed, `CLI changed ledger for ${c.name}`);
    assert.equal(existsSync(`${tsLedger}.reviews.lock.sqlite`), false);
    assertGit(`${c.name} (CLI)`, gitCalls());
  });
}

void test("snapshot: forge ref opens --assets exactly once (no reopen/TOCTOU) and runs <=1 git remote", () => {
  const cwd = makeRepo();
  const { env, assets, tsLedger, gitCalls } = sandbox({ assets: ALIAS_DIRECT });
  const script = `
    import fs from "node:fs";
    import { syncBuiltinESMExports } from "node:module";
    let opens = 0;
    const origOpen = fs.openSync;
    fs.openSync = function (p, ...rest) {
      if (String(p) === process.argv[3]) opens++;
      return origOpen.call(this, p, ...rest);
    };
    syncBuiltinESMExports();
    const { runReviewRoundCommand } = await import(${JSON.stringify(join(ROOT, "engine/src/commands/review/review-round-cli.ts"))});
    const out = runReviewRoundCommand(JSON.parse(process.argv[1]), { cwd: process.argv[2], env: process.env, home: process.env.HOME });
    console.log(JSON.stringify({ opens, out }));
  `;
  const argv = [
    "--ref",
    "github.com/acme/widget#42",
    "--self",
    "--run-id",
    "r1",
    "--now",
    NOW,
    "--repo-dir",
    cwd,
    "--assets",
    assets,
    "--ledger",
    tsLedger,
  ];
  const res = spawnSync(
    process.execPath,
    ["--input-type=module", "-e", script, JSON.stringify(argv), cwd, assets],
    {
      env,
      encoding: "utf8",
      timeout: 10_000,
    },
  );
  assert.equal(res.status, 0, res.stderr);
  const got = JSON.parse(res.stdout.trim()) as {
    opens: number;
    out: { status: string; exitCode: number };
  };
  assert.equal(got.out.status, "handled");
  assert.equal(got.out.exitCode, 0);
  assert.equal(got.opens, 1, `expected --assets opened exactly once, got ${got.opens}`);
  const remoteListings = gitCalls().filter((line) => gitSubcommand(line) === "remote");
  assert.equal(
    remoteListings.length,
    1,
    `expected exactly 1 git remote call, got ${remoteListings.length}: ${gitCalls().join(" | ")}`,
  );
});

void test("meta: assertDeferredClean rejects non-empty stdout, port calls, and argv mutation", () => {
  const { tsLedger, seed } = sandbox();
  const base: EngineResult = { deferred: true, rc: -1, stdout: "", calls: [], reason: "x" };
  assert.throws(() =>
    assertDeferredClean("stdout", { ...base, stdout: "leak\n" }, ["a"], ["a"], tsLedger, seed),
  );
  assert.throws(() =>
    assertDeferredClean("calls", { ...base, calls: ["assets"] }, ["a"], ["a"], tsLedger, seed),
  );
  assert.throws(() => assertDeferredClean("argv", base, ["a"], ["b"], tsLedger, seed));
});
