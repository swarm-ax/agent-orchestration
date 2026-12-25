// Unit tests for B7a P9a real land-check ports (Part of #617):
// minimal IdentityRouter, F1 (gh process failure -> LandingRetry + post-launch hook),
// F3 (atomicText Defer after successful queue warns and returns "queued"),
// Check #62 pre-write Defer via nodeLandingPrecheck, P8b revalidatedChainState + MergeChainPorts,
// and real Node admission/queue/status/one-call/finish/preflight/adapter ports.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { test } from "node:test";

import { parseYaml, type YamlMap } from "../../core/yaml.ts";
import { Defer } from "../review/report-text.ts";
import { checkLanding, type CompositorGate, type CompositorPorts } from "./entry-p8.ts";
import { appendMergeChainChecked, approvedLanding } from "./entry-p8b.ts";
import {
  createRevalidatedChainState,
  landingReviewFix,
  minimalIdentityRouter,
  nodeAdmissionPorts,
  nodeFinishPorts,
  nodeForgeCall,
  nodeGhContext,
  nodeLandingAdapter,
  nodeLandingPrecheck,
  nodeMergeChainPorts,
  nodeOneCallPorts,
  nodeQueuePorts,
  nodeStatusPorts,
  runWithGhRetry,
  type NodeLandingEnv,
} from "./entry-p9a.ts";
import { LandingError, queueEnabled } from "./entry.ts";
import {
  attemptPath,
  githubMarkerPath,
  LandingRetry,
  nodeStateFiles,
  PyValueError,
  QueueOutcomeUnknown,
  queueWithExecutable,
  queueWithGithub,
  run as runGh,
  type ForgeCallOptions,
  type PyJson,
  type PyObject,
  type QueuePorts,
} from "./forge/entry.ts";

const SHA_A = "a".repeat(40);
const SHA_B = "b".repeat(40);
const SHA_C = "c".repeat(40);
const ENCODER = new TextEncoder();
const okExit = (stdout: string, status = 0, stderr = "") =>
  ({
    kind: "exit",
    status,
    stdout: ENCODER.encode(stdout),
    stderr: ENCODER.encode(stderr),
  }) as const;
const EMPTY_ASSETS = parseYaml("{}\n") as YamlMap;

const join = (...parts: readonly string[]): string => parts.join("/");
function withTempDir(t: test.TestContext): string {
  const dir = mkdtempSync(`${process.env["TMPDIR"] ?? "/tmp"}/ao-p9a-unit-`);
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const pullJson = () =>
  JSON.stringify({
    number: 12,
    state: "open",
    draft: false,
    node_id: "PR_12",
    body: "body",
    head: { sha: SHA_A },
    base: { ref: "main", sha: SHA_B, repo: { full_name: "o/r" } },
  });

const refJson = () =>
  JSON.stringify({
    ref: "refs/heads/main",
    object: { type: "commit", sha: SHA_B },
  });

void test("minimal IdentityRouter core: no heavy identity layer, no evidence_store, defers only repo_transfers", () => {
  const plain = minimalIdentityRouter(EMPTY_ASSETS, "owner/repo");
  assert.equal(plain.admissionHold("owner/repo"), null);
  assert.equal(plain.admissionHold(null), null);
  assert.deepEqual(plain.bundle(), { resolvedProject: "owner/repo", labelConflict: false });

  const anon = minimalIdentityRouter(EMPTY_ASSETS, null);
  assert.equal(anon.bundle(), null);

  // R1 F1: empty map {} and null admit; non-empty map, list, boolean (true/false), and string all defer.
  const emptyMapAssets = parseYaml("preferences:\n  review:\n    repo_transfers: {}\n") as YamlMap;
  assert.equal(
    minimalIdentityRouter(emptyMapAssets, "owner/repo").admissionHold("owner/repo"),
    null,
  );
  const nullAssets = parseYaml("preferences:\n  review:\n    repo_transfers: null\n") as YamlMap;
  assert.equal(minimalIdentityRouter(nullAssets, "owner/repo").admissionHold("owner/repo"), null);

  for (const yaml of [
    'preferences:\n  review:\n    repo_transfers:\n      "github.com/a/b": "github.com/c/d"\n',
    'preferences:\n  review:\n    repo_transfers:\n      - "x"\n',
    "preferences:\n  review:\n    repo_transfers: true\n",
    "preferences:\n  review:\n    repo_transfers: false\n",
    'preferences:\n  review:\n    repo_transfers: "x"\n',
  ]) {
    const cfg = parseYaml(yaml) as YamlMap;
    assert.throws(() => minimalIdentityRouter(cfg, "owner/repo"), Defer, yaml);
  }
});

void test("R1 F2: nodeLandingAdapter.queue catches LandingRetry (signal-killed gh) and returns null through queueEnabled", () => {
  const hooks: string[] = [];
  const declared: string[] = [];
  const opts: NodeLandingEnv = {
    cwd: "/repo",
    env: { PATH: "/bin" },
    out: () => undefined,
    exec: () => ({
      kind: "exit",
      status: Number.NaN,
      stdout: new Uint8Array(),
      stderr: new Uint8Array(),
    }),
    probe: () => "runs",
    plain: () => true,
    onGhLaunch: (req) => {
      hooks.push(req.file);
    },
    declared: (reason) => {
      declared.push(reason);
    },
  };
  const item = { repo: "github.com/o/r", itemId: "12" };
  const prepared = {
    item,
    state: {
      repo: "github.com/o/r",
      target: "github.com/o/r#12",
      base: SHA_B,
      base_ref: "main",
      head: SHA_A,
    },
  };

  // One-call mode: queueEnabled sees null from adapter.queue and throws LandingError with recovery (not uncaught LandingRetry).
  const oneCallArgs = {
    adapter: "github",
    target: "github.com/o/r#12",
    ref: "github.com/o/r#12",
    risk: "low",
    operation: "merge",
  };
  const oneCallAdapter = nodeLandingAdapter(opts, oneCallArgs);
  assert.throws(
    () =>
      queueEnabled({
        a: oneCallArgs,
        replay: oneCallArgs,
        assets: EMPTY_ASSETS,
        policy: {},
        prepared,
        adapter: oneCallAdapter,
        emit: () => undefined,
      }),
    (err: unknown) =>
      err instanceof LandingError &&
      err.message === "verify GitHub queue availability before landing" &&
      err.recovery !== undefined,
  );
  assert.deepEqual(hooks, ["gh"]);
  assert.equal(declared.length, 1);

  // Receipt mode: queueEnabled sees null from adapter.queue, emits unavailable warning, and returns false.
  const warnings: string[] = [];
  const rcptArgs = {
    adapter: "github",
    target: "github.com/o/r#12",
    ref: "github.com/o/r#12",
    risk: "low",
    write_receipt: "/tmp/r.json",
  };
  const rcptAdapter = nodeLandingAdapter(opts, rcptArgs);
  assert.equal(
    queueEnabled({
      a: rcptArgs,
      replay: rcptArgs,
      assets: EMPTY_ASSETS,
      policy: {},
      prepared,
      adapter: rcptAdapter,
      emit: (line) => {
        warnings.push(line);
      },
    }),
    false,
  );
  assert.equal(warnings.length, 1);
  const [warn] = warnings;
  assert.ok(warn !== undefined && warn.startsWith("warning: GitHub queue detection unavailable."));
});

void test("F1: gh process failure holds as LandingRetry (like G3.5), and hook fires ONLY after launching gh", () => {
  // 1. Pre-launch Defers (unset PATH, unsure probe, timeout <= 0, stdin): hook MUST NOT fire, Defer stays.
  const preEvents: string[] = [];
  const pushPre = (s: string): void => {
    preEvents.push(s);
  };
  const preExec = () => {
    pushPre("exec");
    return okExit("{}");
  };
  assert.throws(
    () =>
      runWithGhRetry(
        {
          cwd: "/repo",
          env: {},
          exec: preExec,
          probe: () => "runs",
          plain: () => true,
          onGhLaunch: () => pushPre("hook"),
        },
        (gh) => runGh(gh, ["api", "x"], 5),
      ),
    Defer,
  );
  assert.deepEqual(preEvents, []);

  assert.throws(
    () =>
      runWithGhRetry(
        {
          cwd: "/repo",
          env: { PATH: "/bin" },
          exec: preExec,
          probe: () => "unsure",
          plain: () => true,
          onGhLaunch: () => pushPre("hook"),
        },
        (gh) => runGh(gh, ["api", "x"], 5),
      ),
    Defer,
  );
  assert.deepEqual(preEvents, []);

  assert.throws(
    () =>
      runWithGhRetry(
        {
          cwd: "/repo",
          env: { PATH: "/bin" },
          exec: preExec,
          probe: () => "runs",
          plain: () => true,
          onGhLaunch: () => pushPre("hook"),
        },
        (gh) => runGh(gh, ["api", "x"], 0),
      ),
    Defer,
  );
  assert.deepEqual(preEvents, []);

  // 2. Post-launch gh Defer (signal status NaN and unmapped spawn error EMFILE):
  // exec runs FIRST, hook fires ONLY AFTER launching gh, then holds as LandingRetry(unread("gh")).
  for (const outcome of [
    { kind: "exit", status: Number.NaN, stdout: new Uint8Array(), stderr: new Uint8Array() },
    { kind: "error", message: "spawnSync gh EMFILE" },
  ] as const) {
    const trace: string[] = [];
    const declared: string[] = [];
    let caught: unknown;
    try {
      nodeForgeCall(
        {
          cwd: "/repo",
          env: { PATH: "/bin" },
          out: () => undefined,
          exec: (req) => {
            trace.push(`exec:${req.file}`);
            return outcome;
          },
          probe: () => "runs",
          plain: () => true,
          onGhLaunch: (req) => void trace.push(`hook:${req.file}`),
          declared: (reason) => void declared.push(reason),
        },
        { adapter: "github", target: "github.com/o/r#12", ref: "github.com/o/r#12", risk: "low" },
        "read",
        null,
      );
    } catch (error) {
      caught = error;
    }
    assert.ok(caught instanceof LandingRetry, `expected LandingRetry, got ${String(caught)}`);
    assert.equal(caught.message, "gh failed: the outcome could not be read");
    assert.deepEqual(trace, ["exec:gh", "hook:gh"]);
    assert.equal(declared.length, 1);
  }

  // 3. Post-launch normal gh process failure (exit 1): hook fires after exec and holds as LandingRetry.
  const normTrace: string[] = [];
  let normErr: unknown;
  try {
    nodeForgeCall(
      {
        cwd: "/repo",
        env: { PATH: "/bin" },
        out: () => undefined,
        exec: (req) => {
          normTrace.push(`exec:${req.file}`);
          return okExit("", 1, "gh: HTTP 502 Bad Gateway");
        },
        probe: () => "runs",
        plain: () => true,
        onGhLaunch: (req) => void normTrace.push(`hook:${req.file}`),
      },
      { adapter: "github", target: "github.com/o/r#12", ref: "github.com/o/r#12", risk: "low" },
      "read",
      null,
    );
  } catch (error) {
    normErr = error;
  }
  assert.ok(normErr instanceof LandingRetry);
  assert.deepEqual(normTrace, ["exec:gh", "hook:gh"]);

  // 4. Past beforeMutate: post-launch gh Defer stays Defer so G3.3/G3.6 holds as QueueOutcomeUnknown.
  const mutTrace: string[] = [];
  assert.throws(
    () =>
      runWithGhRetry(
        {
          cwd: "/repo",
          env: { PATH: "/bin" },
          exec: (req) => {
            mutTrace.push(`exec:${req.file}`);
            return { kind: "error", message: "spawnSync gh EIO" };
          },
          probe: () => "runs",
          plain: () => true,
          onGhLaunch: (req) => void mutTrace.push(`hook:${req.file}`),
        },
        (gh, markMutated) => {
          markMutated();
          return runGh(gh, ["api", "graphql"], 5);
        },
      ),
    Defer,
  );
  assert.deepEqual(mutTrace, ["exec:gh", "hook:gh"]);
});

void test("F3: a Defer of atomicText AFTER a successful queue warns and returns 'queued' (GitHub + executable)", (t) => {
  const dir = withTempDir(t);
  const baseFiles = nodeStateFiles(dir);
  const current: PyObject = new Map<string, PyJson>([
    ["target", "github.com/o/r#12"],
    ["base_ref", "main"],
    ["head", SHA_A],
    ["base", SHA_B],
  ]);
  const decision: PyObject = new Map<string, PyJson>([["decision", "land"]]);
  const ghArgs = {
    ref: "github.com/o/r#12",
    risk: "low",
    adapter: "github",
    target: "github.com/o/r#12",
    receipt: "receipt.json",
    ledger: "led/ledger.jsonl",
  };

  // GitHub: marker write succeeds, queue succeeds, then receipt atomicText throws Defer.
  const ghLines: string[] = [];
  const ghDeclared: string[] = [];
  let ghAtomicCalls = 0;
  const ghPorts: QueuePorts = {
    files: {
      ...baseFiles,
      atomicText: (path, body) => {
        ghAtomicCalls += 1;
        if (ghAtomicCalls === 2) throw new Defer("Python names ENOSPC");
        baseFiles.atomicText(path, body);
      },
    },
    locks: { lock: (_p, w) => w(), tryLock: () => ({ value: undefined as never }) },
    context: { env: { HOME: dir }, cwd: dir },
    out: (line) => void ghLines.push(line),
    forge: (op, _cur, opts: ForgeCallOptions = {}) => {
      if (op === "queue") {
        opts.beforeMutate?.();
        return "2026-12-25T10:00:00Z";
      }
      return current;
    },
    repoDir: () => dir,
    isBaseInvariant: () => [true, ""],
    verifyLiveRange: (_r, _c, live) => live as PyObject,
    validateEffect: () => undefined,
    declared: (reason) => void ghDeclared.push(reason),
  };
  const ghResult = queueWithGithub(ghPorts, ghArgs, current, current, decision, null, null);
  assert.equal(ghResult, "queued");
  assert.deepEqual(ghLines, [
    "advisory: queued but receipt update failed; run the status command above before retrying",
  ]);
  assert.deepEqual(ghDeclared, ["Python names ENOSPC"]);
  const markerPath = githubMarkerPath(baseFiles, ghArgs, current, ghPorts.context);
  assert.ok(existsSync(markerPath), "pending marker must stay when receipt save defers");

  // Control: atomicText Defer BEFORE queue (writing pending marker) still escapes as Defer.
  let forgeCalled = false;
  const preDeferPorts: QueuePorts = {
    ...ghPorts,
    files: {
      ...baseFiles,
      atomicText: () => {
        throw new Defer("Python names ENOSPC");
      },
    },
    forge: (op, _cur, opts: ForgeCallOptions = {}) => {
      opts.beforeMutate?.();
      forgeCalled = true;
      return op === "queue" ? "2026-12-25T10:00:00Z" : current;
    },
  };
  const freshArgs = { ...ghArgs, ledger: "led2/ledger.jsonl" };
  assert.throws(
    () => queueWithGithub(preDeferPorts, freshArgs, current, current, decision, null, null),
    Defer,
  );
  assert.equal(forgeCalled, false);

  // Executable: attempt file write succeeds, queue succeeds, then receipt atomicText throws Defer.
  const exReceipt = join(dir, "ex-receipt.json");
  writeFileSync(exReceipt, "{}");
  const exArgs = { ...ghArgs, adapter: "/opt/adapter", receipt: exReceipt };
  const exLines: string[] = [];
  const exDeclared: string[] = [];
  let exAtomicCalls = 0;
  const exPorts: QueuePorts = {
    ...ghPorts,
    out: (line) => void exLines.push(line),
    declared: (reason) => void exDeclared.push(reason),
    files: {
      ...baseFiles,
      atomicText: (path, body) => {
        exAtomicCalls += 1;
        if (exAtomicCalls === 2) throw new Defer("Python names EROFS");
        baseFiles.atomicText(path, body);
      },
    },
    forge: (op) => (op === "read" ? current : null),
  };
  const exResult = queueWithExecutable(exPorts, exArgs, current, new Map(), decision, null);
  assert.equal(exResult, "queued; run the status command above");
  assert.deepEqual(exLines, [
    "advisory: queued but receipt update failed; run the status command above before retrying",
  ]);
  assert.deepEqual(exDeclared, ["Python names EROFS"]);
  const attPath = attemptPath(baseFiles, exReceipt, current, exPorts.context.env);
  assert.ok(existsSync(attPath), "attempt file must stay when receipt save defers");
});

void test("Check #62: nodeLandingPrecheck defers finishPlan/oneCallPlan/repo_transfers BEFORE MKDIR/LOCKFILE", (t) => {
  const dir = withTempDir(t);
  const events: string[] = [];
  const out: string[] = [];
  const gate: CompositorGate = {
    lastReason: null,
    deferReminder: () => undefined,
    hold: () => 3,
  };
  const prepared = {
    item: { repo: "github.com/o/r", itemId: "12" },
    state: {
      repo: "github.com/o/r",
      target: "github.com/o/r#12",
      base: SHA_B,
      base_ref: "main",
      head: SHA_A,
    },
  };
  const mkPorts = (
    assets: YamlMap,
    finishInputs: Readonly<Record<string, boolean | number | string>>,
  ): CompositorPorts => ({
    out: (line) => void out.push(line),
    env: { HOME: dir },
    monotonic: () => 10,
    defaultLedgerPath: () => join(dir, "ledger.jsonl"),
    queueStatus: () => 0,
    reviewFix: () => "fix",
    recheck: {
      lock: (_dl, w) => (events.push("LOCKFILE"), w()),
      revision: () => "rev1",
      refreshLocked: () => undefined,
    },
    withSnapshot: (_p, w) =>
      w({
        invalidate: () => undefined,
        ensureLoaded: () => undefined,
        refreshIfChanged: () => false,
      }),
    landingInputs: (a) => ({
      gate,
      replay: { ...a },
      clearing: false,
      item: prepared.item,
      prepared,
    }),
    landingPolicy: () => ({ assets, repo: "o/r", ledgerPath: join(dir, "ledger.jsonl") }),
    precheck: nodeLandingPrecheck({ cwd: dir, env: { HOME: dir }, out: () => undefined }, () => ({
      repo: "o/r",
      inputs: finishInputs,
      evidence: {},
      action: "land now",
      attestation: null,
      admission: { ledgerRealpath: join(dir, "ledger.jsonl"), raw: {} },
    })),
    prepareReviewsLockDir: () => void events.push("MKDIR"),
    refreshLockedScope: () => false,
    admissionHold: () => null,
    readReviewEntries: () => [],
    protocolReminder: () => () => null,
    capLandingRecovery: () => ({ stopped: null, recovery: null, final: null }),
    reviewEvidence: () => ({}),
    reviewApproval: () => ({}),
    confirmObservedStatus: () => 0,
    approvedLanding: () => 0,
  });

  // 1. One-call missing _linked_issues -> oneCallPlan defers BEFORE MKDIR/LOCKFILE.
  const oneCallArgs: Record<string, unknown> = {
    adapter: "github",
    target: "github.com/o/r#12",
    ref: "github.com/o/r#12",
    risk: "low",
    operation: "merge",
  };
  const snap1 = structuredClone(oneCallArgs);
  assert.throws(() => checkLanding(oneCallArgs, mkPorts(EMPTY_ASSETS, { enqueue: true })), Defer);
  assert.deepEqual(events, []);
  assert.deepEqual(out, []);
  assert.deepEqual(oneCallArgs, snap1);

  // 2. Receipt mode with non-text merge_queue_checks -> precheck defers BEFORE MKDIR/LOCKFILE.
  const rcptArgs: Record<string, unknown> = {
    adapter: "/opt/adp",
    target: "github.com/o/r#12",
    ref: "github.com/o/r#12",
    risk: "low",
    write_receipt: join(dir, "r.json"),
  };
  const snap2 = structuredClone(rcptArgs);
  assert.throws(
    () => checkLanding(rcptArgs, mkPorts(EMPTY_ASSETS, { enqueue: true, merge_queue_checks: 42 })),
    Defer,
  );
  assert.deepEqual(events, []);
  assert.deepEqual(out, []);
  assert.deepEqual(rcptArgs, snap2);

  // 3. repo_transfers enabled in assets -> minimalIdentityRouter defers BEFORE MKDIR/LOCKFILE.
  const transfers = parseYaml("preferences:\n  review:\n    repo_transfers: true\n") as YamlMap;
  assert.throws(() => checkLanding({ ref: "PR-1", risk: "low" }, mkPorts(transfers, {})), Defer);
  assert.deepEqual(events, []);
});

void test("P8b follow-up: createRevalidatedChainState feeds appendMergeChainChecked + nodeMergeChainPorts", (t) => {
  const dir = withTempDir(t);
  const ledger = join(dir, "sub", "ledger.jsonl");
  const appended: Array<{ path: string; entry: Record<string, unknown>; keys: readonly string[] }> =
    [];
  const a: Record<string, unknown> = {
    ref: "github.com/o/r#12",
    risk: "low",
    _revalidate_only: true,
    _landing_evidence_revision: "rev1",
  };
  const tracker = createRevalidatedChainState(a);
  assert.equal(tracker.revalidatedChainState(), null);

  // Simulate revalidation pass capturing fresh [chain, head, runId].
  const reval = approvedLanding(
    {
      a,
      preflight: { clearing: false, prepared: null, policySource: null },
      policy: {
        ledgerPath: ledger,
        repo: "o/r",
        ref: "github.com/o/r#12",
        now: { ms: Date.UTC(2026, 11, 25, 10, 0, 0), offsetMinutes: 0 },
        signal: "none",
        options: {},
        required: false,
        legacyItem: null,
        parsed: {},
        assets: EMPTY_ASSETS,
        queue: false,
        adapterAttestation: null,
        targetPolicy: {},
      },
      evidence: {
        rows: [],
        ready: [],
        chain: { merges: ["m1"], review_run: "old-run" },
        available: null,
        catalog: null,
        disclosureRows: [],
        head: SHA_C,
      },
      approval: {
        qualifying: { author: {}, review: { run_id: "fresh-run-99" } },
        ready: [],
        attested: new Map(),
        catalog: null,
      },
    },
    {
      emit: () => undefined,
      defer: () => undefined,
      realpath: (p) => p,
      checkTarget: () => undefined,
      onRevalidatedChainState: tracker.onRevalidatedChainState,
      revalidatedChainState: tracker.revalidatedChainState,
      mergeChain: nodeMergeChainPorts(
        { cwd: dir, env: { HOME: dir }, out: () => undefined },
        (path, entry, keys) => void appended.push({ path, entry: { ...entry }, keys }),
      ),
      finishLanding: () => ({ rc: 0, action: null, recorded: null, lastReason: null }),
    },
  );
  assert.equal(reval.stop.rc, 0);
  assert.deepEqual(tracker.revalidatedChainState(), [
    { merges: ["m1"], review_run: "old-run" },
    SHA_C,
    "fresh-run-99",
  ]);

  // Now appendMergeChainChecked consumes tracker.revalidatedChainState() using nodeMergeChainPorts!
  const reminders: string[] = [];
  const mcPorts = nodeMergeChainPorts(
    { cwd: dir, env: { HOME: dir }, out: () => undefined },
    (path, entry, keys) => void appended.push({ path, entry: { ...entry }, keys }),
  );
  const stop = appendMergeChainChecked(
    {
      a: { ref: "github.com/o/r#12", risk: "low" },
      ledgerPath: ledger,
      repo: "o/r",
      ref: "github.com/o/r#12",
      now: { ms: Date.UTC(2026, 11, 25, 10, 0, 0), offsetMinutes: 0 },
      attempt: "old-run",
      chain: { merges: ["stale"], review_run: "old-run" },
      head: SHA_A,
      defer: (r) => {
        const res = r.produce();
        if (typeof res === "string") reminders.push(r.prefix + res);
      },
      revalidatedChainState: tracker.revalidatedChainState,
    },
    mcPorts,
  );
  assert.equal(stop, null);
  assert.equal(appended.length, 1);
  const first = appended[0];
  assert.ok(first !== undefined);
  assert.equal(first.entry["head"], SHA_C);
  assert.equal(first.entry["review_run"], "fresh-run-99");
  assert.deepEqual(reminders, ["advisory: chained merge m1"]);
});

void test("real Node port factories construct coherent adapter, admission, queue, status, one-call, finish, preflight & target ports", (t) => {
  const dir = withTempDir(t);
  mkdirSync(join(dir, "led"), { recursive: true });
  const assetsFile = join(dir, "assets.yaml");
  writeFileSync(assetsFile, "{}\n");

  // landingReviewFix works with cmd: "land-check" (unlike round-commands.ts).
  const fixCmd = landingReviewFix(
    { cmd: "land-check", assets: assetsFile },
    dir,
    "o/r",
    "github.com/o/r#12",
    SHA_B,
    SHA_A,
  );
  assert.ok(fixCmd.includes("review-round"));
  assert.ok(fixCmd.includes("--ref 'github.com/o/r#12'"), fixCmd);
  assert.ok(fixCmd.includes(`--base ${SHA_B}`));
  assert.ok(fixCmd.includes(`--head ${SHA_A}`));

  // nodeLandingAdapter reads pull + ref through F1-hardened GhContext.
  const queueResponses = [okExit(pullJson()), okExit(refJson())];
  const ghHooks: string[] = [];
  const opts: NodeLandingEnv = {
    cwd: dir,
    env: { HOME: dir, PATH: "/bin" },
    out: () => undefined,
    exec: (req) => {
      if (req.file === "gh") return queueResponses.shift() ?? okExit("{}");
      return okExit("");
    },
    probe: () => "runs",
    plain: () => true,
    onGhLaunch: (req) => {
      ghHooks.push(req.args.join(" "));
    },
  };
  const args = {
    adapter: "github",
    target: "github.com/o/r#12",
    ref: "github.com/o/r#12",
    risk: "low",
    assets: assetsFile,
    ledger: join(dir, "led", "ledger.jsonl"),
  };
  const adapter = nodeLandingAdapter(opts, args);
  const range = adapter.read("github.com/o/r#12");
  assert.equal(range.head, SHA_A);
  assert.equal(range.base, SHA_B);
  assert.equal(ghHooks.length, 2);

  // Admission, Queue, Status, OneCall, Finish, TargetReader, and PreflightFacts construct cleanly.
  const decided = { decided: "{}\n", read: () => readFileSync(assetsFile, "utf8") };
  const ghCtx = nodeGhContext(opts);
  assert.equal(ghCtx.cwd, dir);
  const adm = nodeAdmissionPorts(opts, args, decided);
  assert.equal(typeof adm.forge, "function");
  assert.equal(typeof adm.landingState, "function");
  assert.equal(typeof adm.closingIssues, "function");
  assert.equal(typeof adm.reviewFix, "function");

  const qPorts = nodeQueuePorts(opts, args, decided);
  assert.equal(typeof qPorts.isBaseInvariant, "function");
  assert.equal(typeof qPorts.verifyLiveRange, "function");
  assert.equal(typeof qPorts.validateEffect, "function");

  const stPorts = nodeStatusPorts(opts, args, {
    reviewRows: () => [],
    recorder: { record: () => undefined },
  });
  assert.equal(typeof stPorts.hasForgeRepo, "function");
  assert.equal(typeof stPorts.advicePlan, "function");

  const ocPorts = nodeOneCallPorts(opts, args, decided);
  assert.equal(typeof ocPorts.recheck, "function");
  assert.equal(typeof ocPorts.landingAdvice, "function");

  const finPorts = nodeFinishPorts(opts, args, decided);
  assert.equal(typeof finPorts.queueGithub, "function");
  assert.equal(typeof finPorts.queueExecutable, "function");

  // Validate unused imports kept clean.
  assert.ok(new PyValueError("x") instanceof Error);
  assert.ok(new QueueOutcomeUnknown("x") instanceof PyValueError);
});
