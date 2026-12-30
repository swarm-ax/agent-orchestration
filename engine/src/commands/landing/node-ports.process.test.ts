// Real-Python differential tests for B7a P9a land-check ports (Part of #617):
// verifies parity against skills/agent-orchestration/scripts/orch*.py for:
// - orch_review_range_evidence._review_fix_command (landingReviewFix)
// - F3: queue_with_github post-queue atomicText Defer vs Python save_queued_receipt OSError
// - F1: github_landing gh process failure -> LandingRetry vs Python CalledProcessError
// - P8b: append_merge_chain_checked with createRevalidatedChainState + nodeMergeChainPorts
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { test } from "node:test";

import { Defer } from "../review/report-text.ts";
import { appendMergeChainChecked } from "./entry-p8b.ts";
import {
  createRevalidatedChainState,
  defaultRepoDir,
  landingReviewFix,
  nodeAdmissionPorts,
  nodeForgeCall,
  nodeMergeChainPorts,
} from "./entry-p9a.ts";
import {
  githubMarkerPath,
  LandingRetry,
  nodeStateFiles,
  queueWithGithub,
  type ForgeCallOptions,
  type PyJson,
  type PyObject,
  type QueuePorts,
} from "./forge/entry.ts";

const ROOT = resolve(import.meta.dirname, "../../../..");
const SHA_A = "a".repeat(40);
const SHA_B = "b".repeat(40);
const SHA_C = "c".repeat(40);

const ORACLE = String.raw`
import argparse, contextlib, io, json, os, sys
sys.path.insert(0, "skills/agent-orchestration/scripts")
import orch
core = orch._review_outcome.args[0]
rre = core._sibling_module("orch_review_range_evidence")
qr = core._sibling_module("orch_landing_queue_receipt")
landing = core._sibling_module("orch_landing")

def make_ns(d):
    ns = argparse.Namespace(
        cmd="land-check", ref=None, risk="low", repo=None, repo_name=None, base=None, head=None,
        available=None, ledger=None, assets=None, catalog=None, now=None, adapter=None,
        forge_state=None, target=None, write_receipt=None, merge_method=None, attestation=None,
        operation=None, receipt=None, current_harness=None, review_discovery=None,
        queue_confirmation=None, status=False, plan=False, clear_followup=None, entry=None,
        wait_checks=False,
    )
    for k, v in d.items():
        setattr(ns, k, v)
    return ns

req = json.loads(sys.stdin.read())
out = []
for op in req:
    kind = op["kind"]
    if kind == "review_fix":
        a = make_ns(op["a"])
        out.append(rre._review_fix_command(
            core, a, op["repoDir"], op["repo"], op["ref"], op["base"], op["head"]
        ))
    elif kind == "f3_queue":
        a = make_ns(op["a"])
        cur = op["current"]
        dec = {"decision": "land"}
        orig_fc = core._landing_forge_call
        orig_at = core._atomic_text
        calls = [0]
        def fake_fc(_a, operation, _c, **kw):
            if operation == "queue":
                if kw.get("before_mutate"):
                    kw["before_mutate"]()
                return "2026-12-25T10:00:00Z"
            return cur
        def fake_at(path, text, *args, **kw):
            calls[0] += 1
            if calls[0] == 2:
                raise OSError(28, "No space left on device")
            return orig_at(path, text, *args, **kw)
        core._landing_forge_call = fake_fc
        core._atomic_text = fake_at
        buf = io.StringIO()
        try:
            with contextlib.redirect_stdout(buf):
                res = qr.queue_with_github(core, a, cur, cur, dec, None, None)
            out.append({"result": res, "lines": buf.getvalue().splitlines()})
        finally:
            core._landing_forge_call = orig_fc
            core._atomic_text = orig_at
    elif kind == "f1_gh_fail":
        orig_run = landing.subprocess.run
        def fake_run(*_args, **_kw):
            raise landing.subprocess.CalledProcessError(1, ["gh"], output="", stderr="bad gateway")
        landing.subprocess.run = fake_run
        try:
            landing.github_landing({"operation": "read", "target": "github.com/o/r#12"}, "squash")
            out.append({"err": None})
        except landing.LandingRetry as exc:
            out.append({"err": "LandingRetry", "msg": str(exc)})
        finally:
            landing.subprocess.run = orig_run
    elif kind == "default_repo_dir":
        prev = os.getcwd()
        os.chdir(op["cwd"])
        try:
            out.append(core._default_repo_dir(op["dir"]))
        finally:
            os.chdir(prev)
print(json.dumps(out))
`;

function runOracle(ops: readonly Record<string, unknown>[], env: NodeJS.ProcessEnv): unknown[] {
  const res = spawnSync("python3", ["-c", ORACLE], {
    cwd: ROOT,
    env: { ...env, PYTHONDONTWRITEBYTECODE: "1" },
    input: JSON.stringify(ops),
    encoding: "utf8",
    timeout: 30_000,
  });
  assert.equal(res.status, 0, `python oracle failed: ${res.stderr}`);
  return JSON.parse(res.stdout) as unknown[];
}

void test("differential parity against Python for landingReviewFix, F1, F3, and merge-chain", (t) => {
  const dir = mkdtempSync(join(resolve(process.env["TMPDIR"] ?? "/tmp"), "ao-p9a-diff-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, "py-led"), { recursive: true });
  mkdirSync(join(dir, "ts-led"), { recursive: true });

  const workDir = join(dir, "outside-git");
  const homeDir = join(dir, "home");
  mkdirSync(join(workDir, "sub"), { recursive: true });
  mkdirSync(join(homeDir, "x"), { recursive: true });
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: homeDir };
  const fixCases = [
    {
      a: { ref: "https://github.com/o/r/pull/12" },
      repoDir: dir,
      repo: "o/r",
      ref: "https:-github.com-o-r-pull-12",
      base: SHA_B,
      head: SHA_A,
    },
    {
      a: { assets: join(dir, "assets.yaml") },
      repoDir: dir,
      repo: "o/r",
      ref: "github.com/o/r#12",
      base: SHA_B,
      head: SHA_A,
    },
    { a: {}, repoDir: dir, repo: "", ref: "PR-7", base: null, head: SHA_A },
    {
      a: { ledger: join(dir, "l.jsonl") },
      repoDir: dir,
      repo: "o/r",
      ref: "PR-9",
      base: SHA_B,
      head: null,
    },
  ];

  const currentObj = {
    target: "github.com/o/r#12",
    base_ref: "main",
    head: SHA_A,
    base: SHA_B,
  };
  const pyQueueArgs = {
    ref: "github.com/o/r#12",
    risk: "low",
    adapter: "github",
    target: "github.com/o/r#12",
    receipt: join(dir, "py-receipt.json"),
    ledger: join(dir, "py-led", "ledger.jsonl"),
  };

  const repoDirCases = [".", "sub", "~/x"] as const;
  const ops: Record<string, unknown>[] = [
    ...fixCases.map((c) => ({ kind: "review_fix", ...c })),
    { kind: "f3_queue", a: pyQueueArgs, current: currentObj },
    { kind: "f1_gh_fail" },
    ...repoDirCases.map((d) => ({ kind: "default_repo_dir", cwd: workDir, dir: d })),
  ];

  const pyOut = runOracle(ops, env);
  let idx = 0;

  // 1. landingReviewFix parity
  for (const c of fixCases) {
    assert.equal(landingReviewFix(c.a, c.repoDir, c.repo, c.ref, c.base, c.head), pyOut[idx++]);
  }

  // 2. F3 parity: TS atomicText Defer after successful queue matches Python OSError result + advisory + kept marker.
  const pyF3 = pyOut[idx++] as { result: string; lines: string[] };
  const tsFiles = nodeStateFiles(dir);
  const tsArgs = {
    ...pyQueueArgs,
    receipt: join(dir, "ts-receipt.json"),
    ledger: join(dir, "ts-led", "ledger.jsonl"),
  };
  const tsCur: PyObject = new Map<string, PyJson>(Object.entries(currentObj));
  const tsLines: string[] = [];
  let atomicN = 0;
  const tsPorts: QueuePorts = {
    files: {
      ...tsFiles,
      atomicText: (p, body) => {
        atomicN += 1;
        if (atomicN === 2) throw new Defer("Python names ENOSPC");
        tsFiles.atomicText(p, body);
      },
    },
    locks: { lock: (_p, w) => w(), tryLock: () => ({ value: undefined as never }) },
    context: { env: { HOME: dir }, cwd: dir },
    out: (l) => void tsLines.push(l),
    forge: (op, _cur, opts: ForgeCallOptions = {}) => {
      if (op === "queue") {
        opts.beforeMutate?.();
        return "2026-12-25T10:00:00Z";
      }
      return tsCur;
    },
    repoDir: () => dir,
    isBaseInvariant: () => [true, ""],
    verifyLiveRange: (_r, _c, live) => live as PyObject,
    validateEffect: () => undefined,
  };
  const tsF3 = queueWithGithub(
    tsPorts,
    tsArgs,
    tsCur,
    tsCur,
    new Map<string, PyJson>([["decision", "land"]]),
    null,
    null,
  );
  assert.equal(tsF3, pyF3.result);
  assert.deepEqual(tsLines, pyF3.lines);
  assert.equal(
    existsSync(githubMarkerPath(tsFiles, tsArgs, tsCur, tsPorts.context)),
    existsSync(githubMarkerPath(tsFiles, pyQueueArgs, tsCur, tsPorts.context)),
  );

  // 3. F1 parity: gh failure -> LandingRetry in both Python and TS (with post-launch hook).
  const pyF1 = pyOut[idx++] as { err: string; msg: string };
  assert.equal(pyF1.err, "LandingRetry");
  const hooks: string[] = [];
  let tsF1: unknown;
  try {
    nodeForgeCall(
      {
        cwd: dir,
        env: { PATH: "/bin" },
        out: () => undefined,
        exec: () => ({
          kind: "exit",
          status: 1,
          stdout: new Uint8Array(),
          stderr: new TextEncoder().encode("bad gateway"),
        }),
        probe: () => "runs",
        plain: () => true,
        onGhLaunch: (r) => void hooks.push(r.file),
      },
      { adapter: "github", target: "github.com/o/r#12", ref: "github.com/o/r#12", risk: "low" },
      "read",
      null,
    );
  } catch (e) {
    tsF1 = e;
  }
  assert.ok(tsF1 instanceof LandingRetry);
  assert.equal(tsF1.message, pyF1.msg);
  assert.deepEqual(hooks, ["gh"]);

  // 4. R1 F3 parity: defaultRepoDir & nodeAdmissionPorts.repoDir match Python _default_repo_dir outside git.
  const admPorts = nodeAdmissionPorts(
    { cwd: workDir, env: { HOME: homeDir, PATH: process.env["PATH"] }, out: () => undefined },
    { ref: "PR-1", risk: "low" },
    { decided: "", read: () => "" },
  );
  for (const d of repoDirCases) {
    const pyDir = pyOut[idx++] as string;
    assert.equal(defaultRepoDir(d, { HOME: homeDir, PATH: process.env["PATH"] }, workDir), pyDir);
    assert.equal(admPorts.repoDir(d), pyDir);
  }

  // 5. P8b merge-chain revalidatedChainState + nodeMergeChainPorts end-to-end check.
  const chainLedger = join(dir, "chain", "ledger.jsonl");
  const tracker = createRevalidatedChainState({});
  tracker.onRevalidatedChainState([{ merges: ["c1"], review_run: "r0" }, SHA_C, "r1"]);
  const written: Record<string, unknown>[] = [];
  const mcStop = appendMergeChainChecked(
    {
      a: { ref: "github.com/o/r#12", risk: "low" },
      ledgerPath: chainLedger,
      repo: "o/r",
      ref: "github.com/o/r#12",
      now: { ms: Date.UTC(2026, 11, 25, 10, 0, 0), offsetMinutes: 0 },
      attempt: "r0",
      chain: { merges: ["old"], review_run: "r0" },
      head: SHA_A,
      defer: () => undefined,
      revalidatedChainState: tracker.revalidatedChainState,
    },
    nodeMergeChainPorts({ cwd: dir, env: { HOME: dir }, out: () => undefined }, (_p, entry) => {
      written.push({ ...entry });
    }),
  );
  assert.equal(mcStop, null);
  const firstWritten = written[0];
  assert.ok(firstWritten !== undefined);
  assert.equal(firstWritten["head"], SHA_C);
  assert.equal(firstWritten["review_run"], "r1");
  assert.ok(existsSync(join(dir, "chain")));
});
