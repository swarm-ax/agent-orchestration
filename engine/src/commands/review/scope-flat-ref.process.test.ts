// Enumerated `isFlatRef` inputs for `scope`: only exact stored flattened labels skip the guard.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

import { executeRpc } from "../../rpc-executor.ts";
import { tree } from "../../slice-router/host-shape/tree.ts";
import { flatRefRefusal, isFlatRef } from "../shared/flat-ref.ts";
import { runScopeCommand } from "./scope-cli.ts";

const root = new URL("../../../../", import.meta.url).pathname;
const scripts = join(root, "skills/agent-orchestration/scripts");
const cli = join(root, "engine/src/cli.ts");
const box = mkdtempSync(join(tmpdir(), "ao-scope-flat-ref-"));
after(() => rmSync(box, { recursive: true, force: true }));

const home = join(box, "home");
const assets = join(box, "assets.yaml");
mkdirSync(home);
writeFileSync(assets, "");
const env: Record<string, string> = {
  PATH: process.env.PATH ?? "",
  HOME: home,
  TMPDIR: box,
  XDG_STATE_HOME: join(home, "state"),
  LC_ALL: "C.UTF-8",
  NO_COLOR: "1",
  PYTHONDONTWRITEBYTECODE: "1",
  AO_NO_DAEMON: "1",
  AO_NATIVE: "0",
  AO_HOST_ID: "fixture",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "f",
  GIT_AUTHOR_EMAIL: "f@example.invalid",
  GIT_COMMITTER_NAME: "f",
  GIT_COMMITTER_EMAIL: "f@example.invalid",
};

const repo = join(box, "widget");
mkdirSync(repo);
const git = (...args: string[]) =>
  execFileSync("git", args, { cwd: repo, env, encoding: "utf8" }).trim();
git("-c", "maintenance.auto=false", "-c", "gc.auto=0", "init", "-q", "-b", "main", "--template=");
git("config", "--local", "maintenance.auto", "false");
git("config", "--local", "gc.auto", "0");
git("commit", "-q", "--allow-empty", "-m", "base");
const base = git("rev-parse", "HEAD");
git("commit", "-q", "--allow-empty", "-m", "head");
const head = git("rev-parse", "HEAD");
git("remote", "add", "origin", "https://github.com/acme/widget.git");

let seq = 0;
function makeLedger(seed: readonly object[] = []): string {
  const path = join(box, `ledger-${String(seq++)}.jsonl`);
  writeFileSync(path, seed.map((row) => `${JSON.stringify(row)}\n`).join(""));
  return path;
}

function scopeArgs(ref: string, ledger: string): string[] {
  return [
    "--base",
    base,
    "--head",
    head,
    "--ref",
    ref,
    "--assets",
    assets,
    "--ledger",
    ledger,
    "--now",
    "2026-12-01T00:00:00Z",
    "--author-role",
    "implementer",
    "--author",
    "claude:claude-opus-5-5@high",
  ];
}

const PY_BATCH =
  "import contextlib,io,json,os,sys;sys.path.insert(0,sys.argv[1]);import orch;out=[]\n" +
  "for c in json.load(sys.stdin):\n" +
  ' os.chdir(c["cwd"]);o,e=io.StringIO(),io.StringIO()\n' +
  " with contextlib.redirect_stdout(o),contextlib.redirect_stderr(e):\n" +
  '  try:k=orch.main(["scope",*c["args"]])\n' +
  "  except SystemExit as x:k=x.code if isinstance(x.code,int) else 1\n" +
  ' out.append({"exitCode":k,"stdout":o.getvalue(),"stderr":e.getvalue()})\n' +
  "json.dump(out,sys.stdout)\n";

type RunOut = { exitCode: number | null; stdout: string; stderr: string };
function runPythonBatch(cases: readonly { cwd: string; args: readonly string[] }[]): RunOut[] {
  const res = spawnSync("python3", ["-c", PY_BATCH, scripts], {
    input: JSON.stringify(cases),
    cwd: box,
    env: { ...env, AO_ENGINE: "python" },
    encoding: "utf8",
    timeout: 30_000,
  });
  assert.equal(res.status, 0, res.stderr);
  return JSON.parse(res.stdout) as RunOut[];
}

function runCli(args: readonly string[], allowPython: boolean): RunOut {
  const res = spawnSync(process.execPath, [cli, "scope", ...args], {
    cwd: repo,
    env: { ...env, AO_ENGINE: "ts", AO_ALLOW_PYTHON: allowPython ? "1" : "0" },
    encoding: "utf8",
    timeout: 15_000,
  });
  assert.ifError(res.error);
  return { exitCode: res.status, stdout: res.stdout, stderr: res.stderr };
}

type Row = Record<string, unknown>;
function readRows(path: string): Row[] {
  return readFileSync(path, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const row = JSON.parse(line) as Row;
      delete row.idempotency_key;
      return row;
    });
}

// Every class of input that `isFlatRef` matched on base, none of which is a valid stored label.
type MalformedCase = readonly [
  label: string,
  ref: string,
  checkCli?: boolean,
  directDefer?: boolean,
];
const MALFORMED_FLAT_CASES: readonly MalformedCase[] = [
  ["single-slash https", "https:/github.com/acme/widget/pull/42", true, true],
  ["single-slash http", "http:/github.com/acme/widget/pull/42", false, true],
  ["single backslash", "https:\\github.com\\acme\\widget\\pull\\42", true, true],
  ["double backslash", "https:\\\\github.com\\acme\\widget\\pull\\42", false, true],
  ["missing host (flat)", "https:-pull-42", true],
  ["missing host (short)", "https:-x"],
  ["missing host (slash)", "https:/pull/42", false, true],
  ["undotted host", "https:-acme-widget-pull-42"],
  ["ipv4 host", "https:-127.0.0.1-acme-widget-pull-42"],
  ["dotted numeric host", "https:-999.999.999.999-acme-widget-pull-42"],
  ["single repo segment", "https:-github.com-onlyone-pull-42"],
  ["extra segment files", "https:-github.com-acme-widget-pull-42-files", true],
  ["extra segment commits", "https:-github.com-acme-widget-pull-42-commits-abc"],
  ["extra segment tail", "https:-github.com-acme-widget-pull-42-extra"],
  ["route word in owner", "https:-github.com-issues-widget-pull-42", true],
  ["route word in repo", "https:-github.com-acme-pull-widget-pull-42"],
  ["zero item", "https:-github.com-acme-widget-pull-0"],
  ["leading-zero item", "https:-github.com-acme-widget-pull-042"],
  ["uppercase route", "https:-github.com-acme-widget-PULL-42"],
  ["non-forge flat", "https:-example.com-docs-page"],
  ["credentials flat", "https:-user:fixture-secret@github.com-acme-widget-pull-42", true],
  [
    "credentials single-slash",
    "https:/user:fixture-secret@github.com/acme/widget/pull/42",
    false,
    true,
  ],
  ["credentials colon host", "https:-user:fixture-secret-github.com-acme-widget-pull-42"],
  ["percent-encoded space", "https:-github.com-acme%20org-widget-pull-42", true],
  ["percent-encoded slash", "https:-github.com-acme-widget%2Fpull%2F42"],
  ["percent-encoded single-slash", "https:/github.com/acme%20org/widget/pull/42", false, true],
  ["leading whitespace", " https:-github.com-acme-widget-pull-42", true],
  ["trailing whitespace", "https:-github.com-acme-widget-pull-42 "],
  ["internal whitespace", "https:-github.com acme widget-pull-42"],
  ["scheme whitespace", "https: github.com/acme/widget/pull/42", false, true],
  ["http flat", "http:-github.com-acme-widget-pull-42"],
  ["uppercase HTTPS flat", "HTTPS:-github.com-acme-widget-pull-42"],
  ["dot-git flat", "https:-github.com-acme-widget.git-pull-42"],
  ["double-dash flat", "https:-github.com-acme--widget-pull-42"],
  ["64-char truncated flat", "https:-github.com-acme-widget-with-a-very-long-repository-name-h"],
];

void test("all malformed isFlatRef inputs keep base refusal before effects (no local-ref writes)", () => {
  const pyLedgers = MALFORMED_FLAT_CASES.map(() => makeLedger());
  const pyResults = runPythonBatch(
    MALFORMED_FLAT_CASES.map(([, ref], i) => ({
      cwd: repo,
      args: scopeArgs(ref, pyLedgers[i] ?? ""),
    })),
  );
  for (const [i, [label, ref, checkCli, directDefer]] of MALFORMED_FLAT_CASES.entries()) {
    assert.equal(isFlatRef(ref), true, `${label}: expected base isFlatRef=true`);
    assert.equal(pyResults[i]?.exitCode, 0, `${label}: python baseline`);

    const refusal = flatRefRefusal(["scope", "--base", base, "--ref", ref], { cwd: repo, env });
    assert.ok(refusal !== undefined, `${label}: expected base flat-ref refusal`);
    assert.equal(
      refusal.includes(
        "error: --ref is a flattened ledger label, not a forge ref; nothing was written",
      ),
      true,
      `${label}: unexpected refusal ${refusal}`,
    );
    assert.equal(refusal.includes("fixture-secret"), false, `${label}: leaked secret`);

    if (directDefer === true) {
      const directLedger = makeLedger();
      const before = tree(box);
      assert.deepEqual(
        runScopeCommand(scopeArgs(ref, directLedger), {
          cwd: repo,
          env: { ...env, AO_ENGINE: "ts", AO_ALLOW_PYTHON: "0" },
          home,
        }),
        { status: "defer", reason: "--ref URL needs argparse" },
        `${label}: direct runScopeCommand must defer`,
      );
      assert.deepEqual(tree(box), before, `${label}: direct defer touched files`);
    }

    if (checkCli === true) {
      for (const allowPython of [false, true]) {
        const ledger = makeLedger();
        const before = tree(box);
        const got = runCli(scopeArgs(ref, ledger), allowPython);
        assert.equal(got.exitCode, 2, `${label} allowPython=${String(allowPython)}: ${got.stderr}`);
        assert.equal(got.stdout, "", label);
        assert.ok(got.stderr.includes("is a flattened ledger label"), got.stderr);
        assert.ok(!got.stderr.includes("fixture-secret"), got.stderr);
        assert.deepEqual(tree(box), before, `${label}: CLI wrote files`);
      }
    }
  }
});

void test("RPC refuses malformed single-slash scope --ref before effects and passes stored labels", () => {
  const before = tree(box);
  const badReq = {
    jsonrpc: "2.0",
    id: 1,
    method: "mutate",
    params: {
      command: "scope",
      argv: ["--base", base, "--ref", "https:/github.com/acme/widget/pull/42"],
    },
  };
  const reply = executeRpc(Buffer.from(JSON.stringify(badReq)), { cwd: repo, env, umask: 0o22 });
  assert.equal(reply?.includes("is a flattened ledger label"), true, String(reply));
  assert.deepEqual(tree(box), before);
});

void test("valid stored flattened labels match Python on empty ledger and defer cleanly on non-empty", () => {
  const valid = [
    "https:-github.com-acme-widget-pull-42",
    "https:-github.com-acme-widget-issues-42",
    "https:-forge.example-team-widget-pull-42",
  ];
  const pyLedgers = valid.map(() => makeLedger());
  const pyResults = runPythonBatch(
    valid.map((ref, i) => ({ cwd: repo, args: scopeArgs(ref, pyLedgers[i] ?? "") })),
  );
  for (const [i, ref] of valid.entries()) {
    assert.equal(isFlatRef(ref), true, ref);
    assert.equal(
      flatRefRefusal(["scope", "--base", base, "--ref", ref], { cwd: repo, env }),
      undefined,
      ref,
    );
    const py = pyResults[i];
    assert.ok(py !== undefined, ref);
    const pyRows = readRows(pyLedgers[i] ?? "");
    for (const allowPython of [false, true]) {
      const ledger = makeLedger();
      assert.deepEqual(
        runCli(scopeArgs(ref, ledger), allowPython),
        py,
        `${ref} allowPython=${String(allowPython)}`,
      );
      assert.deepEqual(readRows(ledger), pyRows, `${ref} allowPython=${String(allowPython)}`);
    }
  }
});
