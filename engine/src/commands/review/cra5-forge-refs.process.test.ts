// #617 CRA-5 (Phase 1 red tests): differential parity vs Python orch.py review-round for forge
// refs and repo_aliases, and fail-closed defer checks for edge shapes outside forgeRef/NUMBERED.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";

import { strip } from "../../core/yaml.ts";
import { parseReviewRound } from "../shared/namespace.ts";
import { nodeRoundPorts, runReviewRound, type Row } from "./entry.ts";
import { Defer } from "./report-text.ts";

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
};

const ALIAS_DIRECT = "preferences:\n  ledger:\n    repo_aliases:\n      widget: widget-canon\n";
const ALIAS_REPO = "preferences:\n  ledger:\n    repo_aliases:\n      old-w: new-w\n";
const ALIAS_CHAIN =
  "preferences:\n  ledger:\n    repo_aliases:\n      widget: mid\n      mid: final\n";
const ALIAS_CYCLE =
  "preferences:\n  ledger:\n    repo_aliases:\n      widget: z-name\n      z-name: widget\n";

const PORT_CASES: readonly Case[] = [
  { name: "gh-match", ref: "github.com/acme/widget#42" },
  { name: "gh-match-alias", ref: "github.com/acme/widget#42", assets: ALIAS_DIRECT },
  {
    name: "gh-match-explicit-repo-alias",
    ref: "github.com/acme/widget#42",
    extra: ["--repo", "old-w"],
    assets: ALIAS_REPO,
  },
  { name: "gh-upper-owner-repo", ref: "github.com/Acme/Widget#42" },
  { name: "gh-mismatch-remote", ref: "github.com/other/repo#42" },
  {
    name: "gh-mismatch-repo-flag",
    ref: "github.com/acme/widget#42",
    extra: ["--repo", "other-proj"],
  },
  { name: "gh-whitespace-wrap", ref: "  github.com/acme/widget#42  " },
  { name: "owner-repo-match", ref: "acme/widget#42" },
  { name: "owner-repo-with-repo-flag", ref: "acme/widget#42", extra: ["--repo", "other-proj"] },
  { name: "hash-n", ref: "#42" },
  { name: "hash-n-repo", ref: "#42", extra: ["--repo", "other-proj"] },
  { name: "hash-n-alias", ref: "#42", extra: ["--repo", "old-w"], assets: ALIAS_REPO },
  { name: "hash-zero", ref: "#0" },
  { name: "hash-leading-zero", ref: "#007" },
  { name: "plain-alias", ref: "feat-x", assets: ALIAS_DIRECT },
  { name: "alias-chain", ref: "feat-x", assets: ALIAS_CHAIN },
  { name: "alias-cycle", ref: "feat-x", assets: ALIAS_CYCLE },
];

const DEFER_CASES: readonly Case[] = [
  { name: "gh-url-pr", ref: "https://github.com/acme/widget/pull/42" },
  { name: "gh-url-issue", ref: "https://github.com/acme/widget/issues/42" },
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

function makeRepo(): string {
  const cwd = join(TEMP, "repo");
  if (existsSync(cwd)) return cwd;
  mkdirSync(cwd, { recursive: true });
  const git = (...args: string[]) => {
    const res = spawnSync("git", args, { cwd, env: COMMIT_ENV, encoding: "utf8" });
    assert.equal(res.status, 0, res.stderr);
  };
  git("init", "-b", "main");
  git("remote", "add", "origin", "https://github.com/acme/widget.git");
  writeFileSync(join(cwd, "AGENTS.md"), "## Orchestration\n- Repo-name: widget\n");
  writeFileSync(join(cwd, "a.txt"), "1\n");
  git("add", ".");
  git("commit", "-m", "base");
  return cwd;
}

let boxSeq = 0;
function sandbox(_label: string, assetsText = "") {
  const home = join(TEMP, `box-${boxSeq++}`, "home");
  const cfg = join(home, ".config/agent-orchestration");
  mkdirSync(cfg, { recursive: true });
  const [assets, pyLedger, tsLedger] = [
    join(cfg, "assets.yaml"),
    join(cfg, "py.jsonl"),
    join(cfg, "ts.jsonl"),
  ];
  writeFileSync(assets, assetsText);
  writeFileSync(pyLedger, "");
  writeFileSync(tsLedger, "");
  const env: Record<string, string> = {
    ...BASE_ENV,
    HOME: home,
    XDG_STATE_HOME: join(home, "state"),
    AGENT_ORCHESTRATION_ASSETS: assets,
    AO_HOST_ID: "host-cra5",
    AO_LEDGER_INDEX: "0",
    AO_NO_DAEMON: "1",
    PYTHONDONTWRITEBYTECODE: "1",
  };
  return { env, pyLedger, tsLedger };
}

const readRows = (p: string): Row[] =>
  readFileSync(p, "utf8")
    .split("\n")
    .filter((l) => l !== "")
    .map((l) => {
      const { idempotency_key: _k, ...rest } = JSON.parse(l) as Row;
      return rest;
    });

function runEngine(cwd: string, argv: readonly string[], env: Record<string, string>) {
  const out: string[] = [];
  const calls: string[] = [];
  const parsed = parseReviewRound(["review-round", ...argv], { cwd, home: env.HOME });
  if (parsed.status !== "ok")
    return { deferred: true, rc: -1, stdout: "", calls, reason: parsed.status };
  const base = nodeRoundPorts(parsed.namespace, { env, cwd, print: (l) => out.push(l) });
  const ports: typeof base = {
    ...base,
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

const baseArgv = (c: Case, cwd: string, ledger: string): string[] => [
  "--ref",
  c.ref,
  "--self",
  "--run-id",
  "r1",
  "--now",
  NOW,
  "--repo-dir",
  cwd,
  "--ledger",
  ledger,
  ...(c.extra ?? []),
];

for (const c of PORT_CASES) {
  void test(`port: ${c.name} matches Python stdout, exit code, and ledger row`, () => {
    const cwd = makeRepo();
    const { env, pyLedger, tsLedger } = sandbox(`port-${c.name}`, c.assets);
    const py = runPython(cwd, baseArgv(c, cwd, pyLedger), env);
    const ts = runEngine(cwd, baseArgv(c, cwd, tsLedger), env);
    assert.equal(ts.deferred, false, `engine deferred (${ts.reason})`);
    assert.equal(ts.rc, py.rc);
    assert.equal(ts.stdout.replaceAll(tsLedger, "<L>"), py.stdout.replaceAll(pyLedger, "<L>"));
    assert.deepEqual(readRows(tsLedger), readRows(pyLedger));
  });
}

for (const c of DEFER_CASES) {
  void test(`defer: ${c.name} prints nothing, leaves ledger untouched, calls no adapter, preserves argv`, () => {
    const cwd = makeRepo();
    const { env, tsLedger } = sandbox(`defer-${c.name}`, c.assets);
    const argv = baseArgv(c, cwd, tsLedger);
    const argvBefore = [...argv];
    const ts = runEngine(cwd, argv, env);
    assert.equal(ts.deferred, true, `expected defer for ${c.name}, got rc=${ts.rc}`);
    assert.equal(ts.stdout, "");
    assert.deepEqual(
      ts.calls,
      [],
      `expected zero port calls for ${c.name}, got ${ts.calls.join(",")}`,
    );
    assert.deepEqual(argv, argvBefore);
    assert.equal(readFileSync(tsLedger, "utf8"), "");
    assert.equal(existsSync(`${tsLedger}.reviews.lock.sqlite`), false);
  });
}

void test("strip parity: core strip matches Python str.strip() across whitespace, ctrl, U+FEFF, and U+200B", () => {
  const chars = [
    "\t",
    "\n",
    "\v",
    "\f",
    "\r",
    "\x1c",
    "\x1d",
    "\x1e",
    "\x1f",
    " ",
    "\x85",
    "\xa0",
    "\u1680",
    "\u2000",
    "\u2001",
    "\u2002",
    "\u2003",
    "\u2004",
    "\u2005",
    "\u2006",
    "\u2007",
    "\u2008",
    "\u2009",
    "\u200a",
    "\u200b",
    "\u2028",
    "\u2029",
    "\u202f",
    "\u205f",
    "\u3000",
    "\ufeff",
  ];
  const samples = chars.flatMap((ch) => [
    `${ch}github.com/acme/widget#42`,
    `github.com/acme/widget#42${ch}`,
  ]);
  const py = spawnSync(
    "python3",
    [
      "-B",
      "-c",
      "import json, sys; print(json.dumps([s.strip() for s in json.loads(sys.stdin.read())]))",
    ],
    { input: JSON.stringify(samples), encoding: "utf8", timeout: 15_000 },
  );
  assert.equal(py.status, 0, py.stderr);
  const expected = JSON.parse(py.stdout) as string[];
  const actual = samples.map((s) => strip(s));
  assert.deepEqual(actual, expected);
});
