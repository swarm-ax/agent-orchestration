// Generated scheme x tail matrix for `scope --ref`: verify candidate never regresses vs base/Python.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

import { executeRpc } from "../../rpc-executor.ts";
import { tree } from "../../slice-router/host-shape/tree.ts";
import { isCleanScopeRefUrl, isFlatRef, refUrlNeedsArgparse } from "../shared/scope-url.ts";
import { runScopeCommand } from "./scope-cli.ts";

const root = new URL("../../../../", import.meta.url).pathname;
const scripts = join(root, "skills/agent-orchestration/scripts");
const cli = join(root, "engine/src/cli.ts");
const box = mkdtempSync(join(tmpdir(), "ao-scope-scheme-matrix-"));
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
function makeLedger(): string {
  const path = join(box, `ledger-${String(seq++)}.jsonl`);
  writeFileSync(path, "");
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
  "import contextlib,io,json,os,sys,uuid;sys.path.insert(0,sys.argv[1])\n" +
  "import orch;out=[]\n" +
  "for c in json.load(sys.stdin):\n" +
  ' uuid.uuid4=lambda k=c["key"]:uuid.UUID(hex=k)\n' +
  ' os.chdir(c["cwd"]);o,e=io.StringIO(),io.StringIO()\n' +
  " with contextlib.redirect_stdout(o),contextlib.redirect_stderr(e):\n" +
  '  try:rc=orch.main(["scope",*c["args"]])\n' +
  "  except SystemExit as x:rc=x.code if isinstance(x.code,int) else 1\n" +
  ' out.append({"exitCode":rc,"stdout":o.getvalue(),"stderr":e.getvalue()})\n' +
  "json.dump(out,sys.stdout)\n";

type RunOut = { exitCode: number | null; stdout: string; stderr: string };
function runPythonBatch(
  cases: readonly { cwd: string; args: readonly string[]; key: string }[],
): RunOut[] {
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

function extractKey(bytes: Buffer): string {
  const line = bytes.toString("utf8").trim();
  if (line === "") return "0".repeat(32);
  const parsed = JSON.parse(line) as { idempotency_key?: string };
  return typeof parsed.idempotency_key === "string" ? parsed.idempotency_key : "0".repeat(32);
}

const ZERO_KEY = "0".repeat(32);
function normalizeKey(bytes: Buffer): Buffer {
  const key = extractKey(bytes);
  return Buffer.from(bytes.toString("utf8").replaceAll(key, ZERO_KEY), "utf8");
}

const SCHEMES = ["http:", "https:", "HTTP:", "HTTPS:"] as const;
const TAILS = ["", "x", "release-42", "-", "/", "//", "\\", " ", "123", "."] as const;
const FLAT_TAILS = ["/a", "\\a", " a", "-a"] as const;

void test("invariant: new scheme check only defers when base isFlatRef or URL argparse deferred", () => {
  for (const scheme of SCHEMES) {
    for (const tail of [...TAILS, ...FLAT_TAILS]) {
      const ref = scheme + tail;
      const deferred = refUrlNeedsArgparse("scope", ref);
      const baseWouldDeferOrRefuse =
        (ref.includes("://") && !isCleanScopeRefUrl(ref)) || isFlatRef(ref);
      if (deferred) {
        assert.equal(
          baseWouldDeferOrRefuse,
          true,
          `${JSON.stringify(ref)}: candidate deferred via refUrlNeedsArgparse but base neither refused nor deferred`,
        );
      }
      if (!ref.includes("://") && !isFlatRef(ref)) {
        assert.equal(
          deferred,
          false,
          `${JSON.stringify(ref)}: valid non-flat ref must never defer via refUrlNeedsArgparse`,
        );
      }
    }
  }
});

void test("scheme x tail matrix matches base and Python across direct, CLI, and RPC", () => {
  const refs = SCHEMES.flatMap((scheme) =>
    TAILS.map((tail) => ({ scheme, tail, ref: scheme + tail })),
  );
  const pyLedgers = refs.map(() => makeLedger());
  const pyResults = runPythonBatch(
    refs.map((item, i) => ({
      cwd: repo,
      args: scopeArgs(item.ref, pyLedgers[i] ?? ""),
      key: ZERO_KEY,
    })),
  );

  for (const [i, { tail, ref }] of refs.entries()) {
    const label = JSON.stringify(ref);
    const py = pyResults[i];
    assert.ok(py !== undefined, label);
    const pyBytes = readFileSync(pyLedgers[i] ?? "");
    assert.equal(py.exitCode, 0, `${label}: ${py.stderr}`);
    assert.equal(py.stderr, "", label);
    assert.equal(isFlatRef(ref), false, `${label}: base isFlatRef must be false`);

    // On base, `//` deferred at parseScope (`--ref URL needs argparse`) and trailing space deferred
    // at resolveScopeInput (`scope remote URL`); all other 8 tail shapes answered rc 0 matching Python.
    const baseDefer =
      tail === "//" ? "--ref URL needs argparse" : tail === " " ? "scope remote URL" : undefined;

    if (baseDefer !== undefined) {
      const directLedger = makeLedger();
      const before = tree(box);
      assert.deepEqual(
        runScopeCommand(scopeArgs(ref, directLedger), {
          cwd: repo,
          env: { ...env, AO_ENGINE: "ts", AO_ALLOW_PYTHON: "0" },
          home,
        }),
        { status: "defer", reason: baseDefer },
        `${label}: direct`,
      );
      assert.deepEqual(tree(box), before, `${label}: direct untouched`);

      const rpcLedger = makeLedger();
      const rpcBefore = tree(box);
      const rpcReq = {
        jsonrpc: "2.0",
        id: 1,
        method: "mutate",
        params: { command: "scope", argv: scopeArgs(ref, rpcLedger) },
      };
      assert.equal(
        executeRpc(Buffer.from(JSON.stringify(rpcReq)), { cwd: repo, env, umask: 0o22 }),
        undefined,
        `${label}: rpc defer`,
      );
      assert.deepEqual(tree(box), rpcBefore, `${label}: rpc untouched`);

      const nativeLedger = makeLedger();
      const nativeBefore = tree(box);
      const nativeCli = runCli(scopeArgs(ref, nativeLedger), false);
      assert.equal(nativeCli.exitCode, 1, `${label}: native CLI defer rc`);
      assert.ok(nativeCli.stderr.includes(baseDefer), `${label}: ${nativeCli.stderr}`);
      assert.deepEqual(tree(box), nativeBefore, `${label}: native CLI untouched`);

      const combinedLedger = makeLedger();
      const combinedCli = runCli(scopeArgs(ref, combinedLedger), true);
      assert.deepEqual(combinedCli, py, `${label}: combined CLI`);
      assert.deepEqual(
        normalizeKey(readFileSync(combinedLedger)),
        pyBytes,
        `${label}: combined bytes`,
      );
      continue;
    }

    // Direct: rc 0, exact stdout, exact ledger bytes
    const directLedger = makeLedger();
    const direct = runScopeCommand(scopeArgs(ref, directLedger), {
      cwd: repo,
      env: { ...env, AO_ENGINE: "ts", AO_ALLOW_PYTHON: "0" },
      home,
    });
    assert.deepEqual(
      direct,
      { status: "handled", exitCode: py.exitCode, stdout: py.stdout, stderr: py.stderr },
      `${label}: direct`,
    );
    assert.deepEqual(normalizeKey(readFileSync(directLedger)), pyBytes, `${label}: direct bytes`);

    // RPC mutate: status 0, exact stdout, exact ledger bytes
    const rpcLedger = makeLedger();
    const rpcReq = {
      jsonrpc: "2.0",
      id: 1,
      method: "mutate",
      params: { command: "scope", argv: scopeArgs(ref, rpcLedger) },
    };
    const rpcRaw = executeRpc(Buffer.from(JSON.stringify(rpcReq)), {
      cwd: repo,
      env: { ...env, AO_ENGINE: "ts", AO_ALLOW_PYTHON: "0" },
      umask: 0o22,
    });
    assert.ok(rpcRaw !== undefined, `${label}: rpc must not defer`);
    const rpc = JSON.parse(rpcRaw) as {
      result?: { status: number; stdout: string; stderr: string };
    };
    assert.deepEqual(
      rpc.result
        ? { exitCode: rpc.result.status, stdout: rpc.result.stdout, stderr: rpc.result.stderr }
        : rpc,
      py,
      `${label}: rpc`,
    );
    assert.deepEqual(normalizeKey(readFileSync(rpcLedger)), pyBytes, `${label}: rpc bytes`);

    // Native CLI (`AO_ALLOW_PYTHON=0`): rc 0, exact stdout, exact ledger bytes
    const nativeLedger = makeLedger();
    const nativeCli = runCli(scopeArgs(ref, nativeLedger), false);
    assert.deepEqual(nativeCli, py, `${label}: native CLI`);
    assert.deepEqual(
      normalizeKey(readFileSync(nativeLedger)),
      pyBytes,
      `${label}: native CLI bytes`,
    );
  }
});
