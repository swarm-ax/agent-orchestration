import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import test, { type TestContext } from "node:test";

import { pythonRegex } from "../../parity/regex.ts";
import { deferralReason } from "../shared/result.ts";
import {
  capabilityFailure,
  classifyFailure,
  compileRefusalPatterns,
  parseKnown,
  refusalSelectors,
  REFUSAL_FIELD_RE,
  RESERVE_BEFORE_RETRY,
  RERUN_ACTION_TEXT,
  RETRY_CLASSES,
  MAX_RETRIES,
  FAILURE_CATEGORIES,
  refusalsLockPath,
  withRefusalsLock,
  RefusalsContentionError,
  RefusalsTargetError,
  refusalStep,
  handleRefusalFailure,
  REFUSAL_COMMAND_CHARS,
} from "./entry-failure.ts";
import { scanRefusals } from "./failure-ledger.ts";

const scripts = join(import.meta.dirname, "../../../../skills/agent-orchestration/scripts");
const HOST = "0123456789abcdef0123456789abcdef\n";
const BASE_ASSETS = "version: 1\nproviders:\n  - id: claude\n    status: ok\n";
const NOW_ISO = "2026-06-15T12:00:00+00:00";
const NOW_MS = Date.parse(NOW_ISO);

function pyJson(code: string, payload: unknown): unknown {
  const res = spawnSync("python3", ["-I", "-B", "-c", code, scripts, JSON.stringify(payload)], {
    encoding: "utf8",
  });
  assert.equal(res.status, 0, res.stderr);
  return JSON.parse(res.stdout) as unknown;
}

function sandbox(t: TestContext): {
  dir: string;
  home: string;
  ledger: string;
  assetsPath: string;
  env: Parameters<typeof handleRefusalFailure>[0]["env"] & {
    cwd: string;
    assetsPath: string;
    env: Readonly<Record<string, string | undefined>>;
  };
} {
  const dir = mkdtempSync(join(tmpdir(), "ao-ac16b-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const home = join(dir, "home");
  const state = join(home, ".local/state/agent-orchestration");
  mkdirSync(state, { recursive: true });
  writeFileSync(join(state, "host-id"), HOST, { mode: 0o600 });
  const assetsPath = join(home, "assets.yaml");
  writeFileSync(assetsPath, BASE_ASSETS);
  const env: {
    cwd: string;
    assetsPath: string;
    env: Readonly<Record<string, string | undefined>>;
    skillVersion: string;
    durable: boolean;
  } = {
    cwd: dir,
    assetsPath,
    env: {
      PATH: process.env.PATH,
      HOME: home,
      LANG: "C.UTF-8",
      AGENT_ORCHESTRATION_ASSETS: assetsPath,
    },
    skillVersion: "0.144.6",
    durable: false,
  };
  return { dir, home, ledger: join(home, "ledger.jsonl"), assetsPath, env };
}

function expectDefer(fn: () => unknown, match?: RegExp): void {
  let caught: unknown;
  try {
    fn();
  } catch (err) {
    caught = err;
  }
  const reason = deferralReason(caught);
  assert.ok(reason !== undefined, `expected deferral, got ${String(caught)}`);
  if (match !== undefined) assert.match(reason, match);
}

await test("constants and parseKnown match Python orch_failure.py", () => {
  assert.deepEqual(RETRY_CLASSES, ["context-cap", "tool", "unknown"]);
  assert.equal(MAX_RETRIES, 2);
  assert.deepEqual(FAILURE_CATEGORIES, {
    infra: "no-ops",
    tool: "tool-economy",
    refusal: "refusal",
  });
  assert.ok(RESERVE_BEFORE_RETRY.includes("orch.py select"));
  assert.equal(REFUSAL_COMMAND_CHARS, 200);

  const parsed = parseKnown(["foo\\s+bar=>rerun", "baz=>do  something   else"]);
  assert.equal(parsed.length, 2);
  assert.equal(parsed[0]?.regexText, "foo\\s+bar");
  assert.equal(parsed[0].action, RERUN_ACTION_TEXT);
  assert.equal(parsed[1]?.action, "do something else");

  assert.throws(() => parseKnown(["missing-sep"]), pythonRegex("--known needs REGEX=>ACTION"));
  assert.throws(() => parseKnown(["=>action"]), pythonRegex("--known needs REGEX=>ACTION"));
  assert.throws(() => parseKnown(["pat=>   "]), pythonRegex("--known needs REGEX=>ACTION"));
  expectDefer(() => parseKnown(["[unclosed=>act"]), pythonRegex("--known regex needs Python"));
  expectDefer(() => parseKnown(["(?i)foo=>bar"]), pythonRegex("--known regex needs Python"));
});

await test("classifyFailure and capabilityFailure match Python differentially", () => {
  const cases = [
    { msg: "finish_reason: content_filter", known: [], refusal: ["content_filter"], text: [] },
    {
      msg: "finish_reason=content_filter",
      known: [],
      refusal: ["content|content_filter"],
      text: [],
    },
    { msg: "error_code=safety_block", known: [], refusal: ["safety(_block)??"], text: [] },
    { msg: "stop_reason=policy_x", known: [], refusal: ["policy.*?"], text: [] },
    { msg: 'error_code="safety_block", detail', known: [], refusal: ["safety_block"], text: [] },
    { msg: "finish_reason: 'mismatched\"", known: [], refusal: ["mismatched"], text: [] },
    { msg: "I cannot assist with that request", known: [], refusal: [], text: ["cannot assist"] },
    { msg: "flaky cache miss", known: ["flaky cache=>rerun"], refusal: [], text: [] },
    { msg: "hit your weekly usage limit", known: [], refusal: [], text: [] },
    {
      msg: "rate limit exceeded: 10000 tokens per minute (TPM); try again in 30s",
      known: [],
      refusal: [],
      text: [],
    },
    {
      msg: "HTTP 429 Too Many Requests RPM limit reached",
      known: [],
      refusal: [],
      text: [],
    },
    { msg: "401 unauthorized rpm limit", known: [], refusal: [], text: [] },
    { msg: "RPM mentioned near limit in packaging docs", known: [], refusal: [], text: [] },
    { msg: "quota exceeded, resets in 2 hours", known: [], refusal: [], text: [] },
    { msg: "ECONNRESET while talking to backend", known: [], refusal: [], text: [] },
    { msg: "HTTP 503 service unavailable", known: [], refusal: [], text: [] },
    { msg: "prompt is too long: maximum context length", known: [], refusal: [], text: [] },
    { msg: "InputValidationError: invalid tool call", known: [], refusal: [], text: [] },
    { msg: "model does not support tool calling", known: [], refusal: [], text: [] },
    { msg: "unsupported_reasoning_effort returned", known: [], refusal: [], text: [] },
    { msg: "403 forbidden unsupported_service_tier", known: [], refusal: [], text: [] },
    { msg: "something totally unexpected happened", known: [], refusal: [], text: [] },
  ];

  const py = pyJson(
    `import datetime, json, re, sys
sys.path.insert(0, sys.argv[1])
import orch, orch_failure
now = datetime.datetime.fromisoformat(json.loads(sys.argv[2])["now"])
cases = json.loads(sys.argv[2])["cases"]
out = []
for c in cases:
    known = orch_failure._parse_known(c["known"])
    refusals = [re.compile(p) for p in c["refusal"]]
    refusal_text = [re.compile(p, re.I) for p in c["text"]]
    cls, hit, reset = orch_failure.classify_failure(orch, c["msg"], now, known, refusals, refusal_text=refusal_text)
    text = " ".join(c["msg"].split())
    cap = orch_failure._capability_failure(cls, text)
    out.append({
        "cls": cls,
        "hit": hit[1] if hit else None,
        "hasReset": reset is not None,
        "cap": cap,
    })
print(json.dumps(out))`,
    { now: NOW_ISO, cases },
  ) as Array<{ cls: string; hit: string | null; hasReset: boolean; cap: string | null }>;

  for (let i = 0; i < cases.length; i += 1) {
    const c = cases[i];
    const expected = py[i];
    assert.ok(c !== undefined && expected !== undefined);
    const actual = classifyFailure(c.msg, NOW_MS, {
      known: parseKnown(c.known),
      refusals: c.refusal.map((p) => pythonRegex(p)),
      refusalText: c.text.map((p) => pythonRegex(p, "i")),
    });
    const text = c.msg
      .split(pythonRegex(String.raw`\s+`, "g"))
      .filter(Boolean)
      .join(" ");
    assert.equal(actual.cls, expected.cls, `case ${i} (${c.msg})`);
    assert.equal(actual.knownHit?.regexText ?? null, expected.hit, `case ${i} hit`);
    assert.equal(actual.resetMs !== null, expected.hasReset, `case ${i} reset`);
    assert.equal(capabilityFailure(actual.cls, text) ?? null, expected.cap, `case ${i} cap`);
  }

  const z = classifyFailure("quota exceeded, resets at 3pm", NOW_MS, {
    timeZone: "America/New_York",
  });
  assert.equal(z.resetOff, -240);
  assert.ok(REFUSAL_FIELD_RE instanceof RegExp);
});

await test("refusalSelectors and compileRefusalPatterns match selector precedence", () => {
  assert.deepEqual(refusalSelectors("claudeAgent", "claude-1", "anthropic"), {
    backend: "claudeAgent",
    family: "anthropic",
    modelFamily: "anthropic",
    provider: "claude-1",
  });
  assert.deepEqual(refusalSelectors(undefined, "codex-work", undefined), {
    backend: undefined,
    family: "openai",
    modelFamily: undefined,
    provider: "codex-work",
  });

  type CatMap = NonNullable<Parameters<typeof compileRefusalPatterns>[0]>;
  const catalog: CatMap = new Map([
    [
      "refusal_patterns",
      new Map([
        ["*", ["global_pat"]],
        ["openai", ["openai_pat"]],
        ["codex-work", ["provider_pat", 123]],
      ]),
    ],
  ]);
  const assets: CatMap = new Map([
    [
      "preferences",
      new Map([["refusal", new Map([["patterns", new Map([["*", ["local_pat"]]])]])]]),
    ],
  ]);
  const compiled = compileRefusalPatterns(
    catalog,
    assets,
    refusalSelectors(undefined, "codex-work", undefined),
    false,
  );
  assert.equal(compiled.length, 4);
  const res = classifyFailure("code=provider_pat", NOW_MS, { refusals: compiled });
  assert.equal(res.cls, "refusal");

  for (const bad of ["(?i)foo", "(?x)a b", "a{,3}", "[bad-regex"]) {
    const badCat: CatMap = new Map([["refusal_patterns", new Map([["*", [bad]]])]]);
    expectDefer(
      () =>
        compileRefusalPatterns(
          badCat,
          undefined,
          refusalSelectors(undefined, "x", undefined),
          false,
        ),
      pythonRegex("refusal pattern needs Python"),
    );
  }
});

await test("refusalsLockPath hashes long paths and withRefusalsLock guards contention", (t) => {
  const box = sandbox(t);
  const short = "/tmp/ao/ledger.jsonl";
  assert.equal(refusalsLockPath(short), "/tmp/ao/ledger.jsonl.refusals.lock.sqlite");

  const longFile = join("/tmp/ao", `${"a".repeat(235)}.jsonl`);
  const hashedByName = refusalsLockPath(longFile);
  assert.equal(dirname(hashedByName), "/tmp/ao");
  assert.ok(basename(hashedByName).startsWith("refusals."));
  assert.ok(basename(hashedByName).endsWith(".lock.sqlite"));
  assert.ok(Buffer.byteLength(basename(hashedByName)) <= 247);

  const deepDir = join("/tmp", "d".repeat(120), "e".repeat(120), "f".repeat(120), "g".repeat(120));
  const deepHashed = refusalsLockPath(join(deepDir, "ledger.jsonl"));
  assert.ok(Buffer.byteLength(deepHashed) <= 504);

  // enabled=false creates NO lockfile
  const dryTarget = join(box.home, "dry.jsonl");
  assert.equal(
    withRefusalsLock(dryTarget, false, () => "dry-ok"),
    "dry-ok",
  );
  assert.equal(existsSync(refusalsLockPath(dryTarget)), false);

  // contention throws RefusalsContentionError with unmutated argv
  const argv = Object.freeze(["orch.py", "failure", "--ref", "item-1", "--provider", "my dir"]);
  assert.throws(
    () =>
      withRefusalsLock(box.ledger, true, () => "never", {
        argv,
        wait: { timeout: 20, min: 1_000, max: 2_000 },
        hold: () => {
          throw new Error("busy");
        },
        tryHold: () => undefined,
      }),
    (err: unknown) => {
      assert.ok(err instanceof RefusalsContentionError);
      assert.equal(err.reason, "lock-timeout");
      assert.ok(err.actionLine.includes("'my dir'"));
      return true;
    },
  );
  assert.deepEqual(argv, ["orch.py", "failure", "--ref", "item-1", "--provider", "my dir"]);

  // unusable symlink lock throws RefusalsTargetError
  const symTarget = join(box.home, "sym.jsonl");
  const decoy = join(box.home, "decoy");
  writeFileSync(decoy, "", { mode: 0o600 });
  symlinkSync(decoy, refusalsLockPath(symTarget));
  assert.throws(
    () =>
      withRefusalsLock(symTarget, true, () => "never", {
        wait: { timeout: 20, min: 1_000, max: 2_000 },
      }),
    (err: unknown) => err instanceof RefusalsTargetError,
  );

  // bad mode lock throws RefusalsTargetError
  const modeTarget = join(box.home, "mode.jsonl");
  writeFileSync(refusalsLockPath(modeTarget), "");
  chmodSync(refusalsLockPath(modeTarget), 0o644);
  assert.throws(
    () =>
      withRefusalsLock(modeTarget, true, () => "never", {
        wait: { timeout: 20, min: 1_000, max: 2_000 },
      }),
    (err: unknown) => err instanceof RefusalsTargetError,
  );
});

await test("refusalStep and handleRefusalFailure match Python differentially (record, replay, mismatch, dry-run, defer)", (t) => {
  const box = sandbox(t);
  assert.equal(refusalStep(true, 0, 1, 2, 2, false), "stop");
  assert.equal(refusalStep(false, 0, 1, 2, 2, true), "stop");
  assert.equal(refusalStep(false, 0, 1, 1, 2, true), "switch");
  assert.equal(refusalStep(false, 1, 1, 1, 2, false), "switch");
  assert.equal(refusalStep(false, 0, 1, 1, 2, false), "retry");

  const baseInput = {
    ledgerReal: box.ledger,
    ledgerLimit: 0,
    env: box.env,
    argv: Object.freeze(["orch.py", "failure", "--ref", "item-1"]),
    nowIso: NOW_ISO,
    repo: "demo",
    ref: "item-1",
    role: "implementer",
    provider: "claude",
    model: "claude-opus-5-5",
    runId: "run-1",
    family: "anthropic",
    evidence: { error_excerpt: "refused", error_hash: "h1" },
    writeFriction: true,
    capped: true,
    retries: 1,
    reword: true,
    maxFamilies: 2,
    longRunning: false,
    full: false,
    unreadable: false,
    assetsPath: box.assetsPath,
    hasSelect: false,
  };

  // Defer-before-lock leaves zero output, unmutated argv, and NO lockfile
  const deferLedger = join(box.home, "defer.jsonl");
  const deferRes = handleRefusalFailure({ ...baseInput, ledgerReal: deferLedger, hasSelect: true });
  assert.equal(deferRes.status, "defer");
  assert.equal(existsSync(refusalsLockPath(deferLedger)), false);
  assert.equal(existsSync(deferLedger), false);

  // Invalid provider/runId returns exit 1 with no lockfile
  const badRes = handleRefusalFailure({ ...baseInput, provider: "bad provider!" });
  assert.equal(badRes.status, "handled");
  assert.equal(badRes.exitCode, 1);
  assert.match(badRes.stdout, pythonRegex("action: rerun failure with the target --repo"));
  assert.equal(existsSync(refusalsLockPath(box.ledger)), false);

  // Differential comparison against Python _refusal_failure for first record, replay, and provider mismatch
  const tsLedger = join(box.home, "ts.jsonl");
  const pyLedger = join(box.home, "py.jsonl");
  const firstTs = handleRefusalFailure({ ...baseInput, ledgerReal: tsLedger });
  const replayTs = handleRefusalFailure({ ...baseInput, ledgerReal: tsLedger });
  const mismatchTs = handleRefusalFailure({
    ...baseInput,
    ledgerReal: tsLedger,
    provider: "codex",
  });
  const secondTs = handleRefusalFailure({
    ...baseInput,
    ledgerReal: tsLedger,
    runId: "run-2",
    provider: "claude",
  });
  const thirdTs = handleRefusalFailure({
    ...baseInput,
    ledgerReal: tsLedger,
    runId: "run-3",
    provider: "codex",
    family: "openai",
  });
  const fullTs = handleRefusalFailure({
    ...baseInput,
    ledgerReal: tsLedger,
    runId: "run-1",
    full: true,
  });

  const pyOut = pyJson(
    `import argparse, contextlib, datetime, io, json, sys
sys.path.insert(0, sys.argv[1])
import orch, orch_failure
cfg = json.loads(sys.argv[2])
now = datetime.datetime.fromisoformat(cfg["now"])
def run(provider, run_id, family, full=False):
    orch._FULL = full
    a = argparse.Namespace(provider=provider, model="claude-opus-5-5", run_id=run_id, select=None, long_running=False, assets=cfg["assets"])
    buf = io.StringIO()
    with contextlib.redirect_stdout(buf):
        rc = orch_failure._refusal_failure(orch, a, cfg["ledger"], cfg["dir"], {}, now, "item-1", {"error_excerpt": "refused", "error_hash": "h1"}, family, True, repo="demo", role="implementer", capped=True)
    return {"rc": rc, "stdout": buf.getvalue()}
print(json.dumps({
    "first": run("claude", "run-1", "anthropic"),
    "replay": run("claude", "run-1", "anthropic"),
    "mismatch": run("codex", "run-1", "anthropic"),
    "second": run("claude", "run-2", "anthropic"),
    "third": run("codex", "run-3", "openai"),
    "full": run("claude", "run-1", "anthropic", True),
}))`,
    { now: NOW_ISO, ledger: pyLedger, assets: box.assetsPath, dir: box.dir },
  ) as Record<string, { rc: number; stdout: string }>;

  for (const [label, tsRes, pyRes] of [
    ["first", firstTs, pyOut.first],
    ["replay", replayTs, pyOut.replay],
    ["mismatch", mismatchTs, pyOut.mismatch],
    ["second", secondTs, pyOut.second],
    ["third", thirdTs, pyOut.third],
    ["full", fullTs, pyOut.full],
  ] as const) {
    assert.ok(pyRes !== undefined, label);
    assert.equal(tsRes.status, "handled", label);
    assert.equal(tsRes.exitCode, pyRes.rc, `${label} rc`);
    assert.equal(tsRes.stdout, pyRes.stdout, `${label} stdout`);
  }

  // Dedup check: replay did NOT add a duplicate row (3 distinct runs recorded)
  const rows = readFileSync(tsLedger, "utf8")
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l) as Record<string, unknown>);
  assert.equal(rows.length, 3);
  assert.deepEqual(
    rows.map((r) => r.run_id),
    ["run-1", "run-2", "run-3"],
  );
  assert.equal(rows[0]?.provider_given, true);
  assert.equal(rows[0].family, "anthropic");
  assert.equal(rows[0].component, "skill:agent-orchestration");

  // Dry-run does not write or create lockfile
  const dryLedger = join(box.home, "dry-refusal.jsonl");
  const dryRes = handleRefusalFailure({
    ...baseInput,
    ledgerReal: dryLedger,
    writeFriction: false,
  });
  assert.equal(dryRes.status, "handled");
  assert.equal(existsSync(dryLedger), false);
  assert.equal(existsSync(refusalsLockPath(dryLedger)), false);

  // Defer-before-lock (F3): corrupt JSON, non-object row, CR, invalid skillVersion, missing host-id create NO lockfile
  for (const [name, content] of [
    ["corrupt.jsonl", "{bad json\n"],
    ["nonobj.jsonl", "[1,2,3]\n"],
    ["cr.jsonl", '{"event":"friction"}\r\n'],
  ] as const) {
    const p = join(box.home, name);
    writeFileSync(p, content);
    const res = handleRefusalFailure({ ...baseInput, ledgerReal: p });
    assert.equal(res.status, "defer", name);
    assert.equal(readFileSync(p, "utf8"), content, name);
    assert.equal(existsSync(refusalsLockPath(p)), false, `${name} lockfile`);
  }
  const badVerLedger = join(box.home, "badver.jsonl");
  assert.equal(
    handleRefusalFailure({
      ...baseInput,
      ledgerReal: badVerLedger,
      env: { ...box.env, skillVersion: "not a version!" },
    }).status,
    "defer",
  );
  assert.equal(existsSync(refusalsLockPath(badVerLedger)), false);
  const noHostHome = join(box.dir, "no-host-home");
  mkdirSync(join(noHostHome, ".local/state/agent-orchestration"), { recursive: true });
  writeFileSync(join(noHostHome, ".local/state/agent-orchestration/host-id"), "bad host id\n");
  const noHostLedger = join(noHostHome, "ledger.jsonl");
  assert.equal(
    handleRefusalFailure({
      ...baseInput,
      ledgerReal: noHostLedger,
      env: { ...box.env, env: { ...box.env.env, HOME: noHostHome } },
    }).status,
    "defer",
  );
  assert.equal(existsSync(refusalsLockPath(noHostLedger)), false);

  // scanRefusals handles provider_given: null identically to omitted (F1)
  const nullGivenLedger = join(box.home, "null-given.jsonl");
  writeFileSync(
    nullGivenLedger,
    [
      JSON.stringify({
        event: "friction",
        repo: "demo",
        ref: "item-1",
        category: "refusal",
        role: "implementer",
        provider: "claude",
        provider_given: null,
        family: "anthropic",
        run_id: "r1",
      }),
      JSON.stringify({
        event: "friction",
        repo: "demo",
        ref: "item-1",
        category: "refusal",
        role: "implementer",
        provider: "unknown",
        provider_given: null,
        run_id: "r2",
      }),
    ].join("\n") + "\n",
  );
  const scanned = scanRefusals(nullGivenLedger, "demo", "item-1", "implementer", undefined);
  assert.equal(scanned.attemptsBy.get("claude"), 1);
  assert.equal(scanned.attemptsBy.get(undefined), 1);
  assert.deepEqual([...scanned.refused], ["claude"]);
});

const refusalInput = (box: ReturnType<typeof sandbox>, ledgerReal: string) => ({
  ledgerReal,
  ledgerLimit: 0,
  env: box.env,
  argv: ["orch.py", "failure", "--ref", "item-1"],
  nowIso: NOW_ISO,
  repo: "demo",
  ref: "item-1",
  role: "implementer",
  provider: "claude",
  model: undefined,
  runId: "run-1",
  family: "anthropic",
  evidence: { error_excerpt: "refused", error_hash: "h1" },
  writeFriction: true,
  capped: false,
  retries: 1,
  reword: false,
  maxFamilies: 2,
  longRunning: false,
  full: false,
  unreadable: false,
  assetsPath: box.assetsPath,
  hasSelect: false,
});

await test("handleRefusalFailure defers before it creates a ledger folder or a lock", (t) => {
  const box = sandbox(t);
  // The ledger's write lock name would exceed NAME_MAX.
  const missing = join(box.home, "missing");
  const long = join(missing, `${"l".repeat(240)}.jsonl`);
  assert.equal(handleRefusalFailure(refusalInput(box, long)).status, "defer");
  assert.equal(existsSync(missing), false, "parent folder created");

  // An ordered ledger is one only Python appends to.
  writeFileSync(`${box.ledger}.order`, "");
  assert.equal(handleRefusalFailure(refusalInput(box, box.ledger)).status, "defer");
  assert.equal(existsSync(refusalsLockPath(box.ledger)), false, "refusals lock created");
});

await test("handleRefusalFailure answers a defer found under its lock with a rerun action", (t) => {
  const box = sandbox(t);
  let reads = 0;
  // The preflight reads a good version; the append under the lock reads a bad one.
  const env = {
    ...box.env,
    get skillVersion() {
      return reads++ === 0 ? box.env.skillVersion : "not a version!";
    },
  };
  const res = handleRefusalFailure({ ...refusalInput(box, box.ledger), env });
  assert.equal(res.status, "handled", JSON.stringify(res));
  assert.equal(res.exitCode, 1);
  assert.equal(
    res.stdout,
    `action: ledger changed during write; check ${box.ledger} and rerun orch.py failure --ref item-1\n`,
  );
  assert.equal(existsSync(box.ledger), false);
});
