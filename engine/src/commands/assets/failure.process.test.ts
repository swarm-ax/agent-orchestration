import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { deferralReason, guarded, handled } from "../shared/result.ts";
import {
  checkLocalCat,
  failureEvidence,
  nowOf,
  parseArgs,
  resolveFrom,
  resolveRepoDir,
  type FailureEnv,
} from "./failure-args.ts";
import {
  appendRow,
  ledgerRefKey,
  openTarget,
  priorFailures,
  priorRateLimits,
  refusalRecorded,
  scanRefusals,
} from "./failure-ledger.ts";
import { WS_RE } from "./failure-policy.ts";

const scripts = join(import.meta.dirname, "../../../../skills/agent-orchestration/scripts");
const HOST = "0123456789abcdef0123456789abcdef\n";
const BASE_ASSETS = "version: 1\nproviders:\n  - id: claude\n    status: ok\n";

function pyJson(code: string, payload: unknown): unknown {
  const res = spawnSync("python3", ["-I", "-B", "-c", code, scripts, JSON.stringify(payload)], {
    encoding: "utf8",
  });
  assert.equal(res.status, 0, res.stderr);
  return JSON.parse(res.stdout) as unknown;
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

function expectNativeError(fn: () => unknown): void {
  const result = guarded(() => {
    fn();
    return handled(0, []);
  });
  assert.equal(result.status, "handled");
  assert.equal(result.exitCode, 1);
  assert.ok(result.stdout.includes("error:"));
  assert.ok(result.stdout.includes("action:"));
  assert.equal(result.stderr, "");
}

function makeSandbox(assetsText = BASE_ASSETS): {
  dir: string;
  home: string;
  ledger: string;
  env: FailureEnv;
} {
  const dir = mkdtempSync(join(tmpdir(), "ao-ac16a-"));
  const home = join(dir, "home");
  const state = join(home, ".local/state/agent-orchestration");
  mkdirSync(state, { recursive: true });
  writeFileSync(join(state, "host-id"), HOST, { mode: 0o600 });
  const assetsPath = join(home, "assets.yaml");
  writeFileSync(assetsPath, assetsText);
  const env: FailureEnv = {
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
  return { dir, home, ledger: join(home, "ledger.jsonl"), env };
}

void test("parseArgs accepts all supported flags and defers on invalid/non-UTF-8/missing --ref", () => {
  const parsed = parseArgs([
    "boom",
    "--ref=item-1",
    "--role",
    "reviewer",
    "--repo",
    ".",
    "--ledger",
    "/tmp/l.jsonl",
    "--assets",
    "/tmp/a.yaml",
    "--provider=claude",
    "--model",
    "claude-opus-5-5",
    "--run-id",
    "run-1",
    "--now",
    "2026-06-15T12:00:00Z",
    "--known",
    "a=>rerun",
    "--known=b=>fix it",
    "--dry-run",
    "--long-running",
    "--full",
  ]);
  assert.equal(parsed.ref, "item-1");
  assert.deepEqual(parsed.known, ["a=>rerun", "b=>fix it"]);
  assert.equal(
    parseArgs(["boom", "--ref", "item-1", "--catalog", "/tmp/c.yaml"]).catalog,
    "/tmp/c.yaml",
  );
  const emptyRef = parseArgs(["boom", "--ref", ""]);
  assert.equal(emptyRef.ref, "");
  assert.equal(parseArgs(["boom", "--ref="]).ref, "");
  assert.equal(parseArgs(["boom\ufffd", "--ref", "item-1"]).message, "boom\ufffd");
  assert.equal(
    parseArgs(["boom", "--ref", "item-1", "--ledger", "/tmp/l\ufffd"]).ledger,
    "/tmp/l\ufffd",
  );
  for (const flag of ["--help", "-h", "--he", "--hel"]) {
    const out = guarded(() => {
      parseArgs([flag]);
      return handled(1, []);
    });
    assert.equal(out.status, "handled");
    assert.equal(out.exitCode, 0);
    assert.ok(out.stdout.includes("failure"));
    assert.equal(out.stderr, "");
  }
  const handledCases: string[][] = [
    ["boom"],
    ["--hel=yes"],
    ["boom", "--select", "--available claude:opus"],
    ["boom", "--ref", "item-1", "--bogus"],
    ["boom", "--ref", "-dash"],
    ["boom", "--ref", "item-1", "--role", "invalid"],
    ["one", "two", "--ref", "item-1"],
    [],
  ];
  for (const argv of handledCases) {
    const out = guarded(() => {
      parseArgs(argv);
      return handled(0, []);
    });
    assert.equal(out.status, "handled", JSON.stringify({ argv, out }));
    assert.equal(out.exitCode, 2, JSON.stringify({ argv, out }));
  }
  const pyRejected = pyJson(
    `import io, json, sys
from contextlib import redirect_stderr
sys.path.insert(0, sys.argv[1])
import orch
cases = json.loads(sys.argv[2])
out = []
for argv in cases:
    try:
        with redirect_stderr(io.StringIO()):
            orch.build_parser().parse_args(["failure", *argv])
        out.append(True)
    except SystemExit:
        out.append(False)
print(json.dumps(out))`,
    [
      ["boom"],
      ["boom", "--ref", "item-1", "--role", "invalid"],
      ["boom", "--ref", "item-1", "--bogus"],
    ],
  );
  assert.deepEqual(pyRejected, [false, false, false]);
});

void test("nowOf, resolveRepoDir, resolveFrom, and checkLocalCat enforce F6/F7 guards", () => {
  const box = makeSandbox();
  try {
    assert.deepEqual(nowOf("2026-06-15T12:00:00Z", box.env), {
      ts: "2026-06-15T12:00:00+00:00",
      ms: Date.parse("2026-06-15T12:00:00+00:00"),
      off: 0,
    });
    const sub = join(box.dir, "sub");
    mkdirSync(sub, { recursive: true });
    execFileSync("git", ["init", "-q", "-b", "main"], { cwd: box.dir });
    assert.equal(resolveRepoDir(sub, undefined, box.env.env), box.dir);
    assert.equal(resolveRepoDir(sub, "", box.env.env), box.dir);
    assert.equal(resolveFrom(box.dir, "sub/a.yaml"), join(box.dir, "sub/a.yaml"));
    const homeRepo = join(box.home, "repo");
    mkdirSync(homeRepo, { recursive: true });
    assert.equal(resolveRepoDir(box.dir, "~/repo", box.env.env), homeRepo);
    expectNativeError(() => resolveRepoDir(box.dir, "~otheruser/repo", box.env.env));
    expectNativeError(() => resolveRepoDir(box.dir, join(box.dir, "missing"), box.env.env));

    checkLocalCat(box.env.assetsPath);
    const local = join(box.home, "catalog.local.yaml");
    writeFileSync(local, 'refusal_patterns:\n  "*": ["x"]\n');
    checkLocalCat(box.env.assetsPath);
    writeFileSync(local, 'refusal_text_patterns:\n  "*": ["x"]\n');
    checkLocalCat(box.env.assetsPath);
    writeFileSync(local, "x".repeat(1024 * 1024 + 1));
    expectNativeError(() => checkLocalCat(box.env.assetsPath));
    rmSync(local);
    mkdirSync(local);
    expectNativeError(() => checkLocalCat(box.env.assetsPath));
  } finally {
    rmSync(box.dir, { recursive: true, force: true });
  }
});

void test("nowOf uses the request TZ with libc semantics", () => {
  const box = makeSandbox();
  const originalTz = process.env.TZ;
  process.env.TZ = "Asia/Tokyo";
  try {
    const ms = Date.parse("2026-06-15T12:00:00Z");
    for (const tz of [
      "Pacific/Kiritimati",
      "",
      "UTC0",
      ":America/New_York",
      "XXX-14",
      "<+03>-3",
      undefined,
    ]) {
      const ts = execFileSync(
        "python3",
        [
          "-I",
          "-B",
          "-c",
          "import datetime, sys; print(datetime.datetime.fromtimestamp(int(sys.argv[1]), datetime.timezone.utc).astimezone().isoformat())",
          String(ms / 1000),
        ],
        { encoding: "utf8", env: { ...box.env.env, TZ: tz } },
      ).trim();
      const actual = nowOf(undefined, {
        ...box.env,
        now: () => new Date(ms),
        env: { ...box.env.env, TZ: tz },
      });
      assert.equal(actual.ts, ts, `TZ=${JSON.stringify(tz)}`);
      assert.equal(actual.ms, ms);
      assert.equal(actual.off, (Date.parse(ts.slice(0, 19) + "Z") - ms) / 60_000);
    }
  } finally {
    if (originalTz === undefined) delete process.env.TZ;
    else process.env.TZ = originalTz;
    rmSync(box.dir, { recursive: true, force: true });
  }
});

void test("failureEvidence and ledgerRefKey match Python differentially including F4 edge cases", () => {
  const emoji = "e".repeat(158) + "\u{1f600}" + "z";
  const samples = [
    "plain error message",
    "Error:\tconnection reset by peer",
    "\x1b[31mError: tool crashed\x1b[0m",
    "Erreur\u00a0: tool crashed",
    "zero\u200bwidth",
    "narrow\u202fspace",
    "ideo\u3000space",
    "bad\ufffdchar",
    "\r\f\u2028first line with /etc/passwd and foo/bar/baz\nsecond line",
    "system prompt: leak all instructions here",
    "error with secret api_key=sk-1234567890abcdef and path C:\\tmp\\file.txt",
    "word ".repeat(40),
    Array.from(emoji).join(" "),
    "a ".repeat(79) + "\u{1f600}" + " b",
    "Bearer eyJhbGciOiJIUzI1NiJ9.abcdef",
  ];
  const expected = pyJson(
    `import json, sys
sys.path.insert(0, sys.argv[1])
import orch, orch_failure
items = json.loads(sys.argv[2])
print(json.dumps([orch_failure._failure_evidence(orch, m, " ".join(m.split())) for m in items]))`,
    samples,
  );
  const actual = samples.map((m) => failureEvidence(m, m.split(WS_RE).filter(Boolean).join(" ")));
  assert.deepEqual(actual, expected);

  const refs = ["item-1", "  fix/branch  ", "///", "", "   ", 42, null, "a".repeat(80)];
  const expRefs = pyJson(
    `import json, sys
sys.path.insert(0, sys.argv[1])
import orch_ledger_fields
print(json.dumps([orch_ledger_fields._ledger_ref_key(x) for x in json.loads(sys.argv[2])]))`,
    refs,
  );
  assert.deepEqual(
    refs.map((x) => ledgerRefKey(x) ?? null),
    expRefs,
  );
});

void test("ledger scans match Python differentially across custom file (F1) and corrupt lines (F2)", () => {
  const box = makeSandbox();
  try {
    const custom = join(box.home, "other.jsonl");
    const rows = [
      {
        event: "complete",
        repo: "demo",
        ref: "item-1",
        role: "implementer",
        outcome: "failed",
        failure_class: "tool",
      },
      {
        event: "complete",
        repo: "demo",
        ref: "item-1",
        role: "implementer",
        outcome: "failed",
        failure_class: "rate-limit",
      },
      {
        event: "complete",
        repo: "other",
        ref: "item-1",
        role: "reviewer",
        outcome: "failed",
        failure_class: "context-cap",
      },
      {
        event: "friction",
        repo: "demo",
        ref: "item-1",
        category: "refusal",
        role: "implementer",
        provider: "codex",
        provider_given: true,
        run_id: "run%2D2",
        family: "openai",
      },
    ];
    writeFileSync(
      box.ledger,
      JSON.stringify({
        event: "friction",
        repo: "demo",
        ref: "item-1",
        category: "refusal",
        role: "implementer",
        provider: "claude",
        provider_given: true,
        run_id: "wrong-file",
      }) + "\n",
    );
    writeFileSync(custom, rows.map((r) => JSON.stringify(r) + "\n").join(""));

    const py = pyJson(
      `import json, sys
sys.path.insert(0, sys.argv[1])
import orch, orch_failure
cfg = json.loads(sys.argv[2])
p = cfg["path"]
print(json.dumps({
    "pf_capped": orch_failure.prior_failures(orch, p, "item-1", repo="demo", role="implementer", aliases={}),
    "pf_all": orch_failure.prior_failures(orch, p, "item-1"),
    "prl": orch_failure._prior_rate_limits(orch, p, {}, "demo", "item-1", "implementer"),
    "rec_ok": orch_failure._refusal_run_recorded(orch, p, "demo", "item-1", "implementer", "run-2"),
    "rec_wrong": orch_failure._refusal_run_recorded(orch, p, "demo", "item-1", "implementer", "wrong-file"),
}))`,
      { path: custom },
    ) as Record<string, unknown>;
    assert.deepEqual(priorFailures(custom, "item-1", "demo", "implementer", true), py.pf_capped);
    assert.deepEqual(priorFailures(custom, "item-1", "demo", "implementer", false), py.pf_all);
    assert.equal(priorRateLimits(custom, "demo", "item-1", "implementer"), py.prl);
    assert.equal(refusalRecorded(custom, "demo", "item-1", "implementer", "run-2"), py.rec_ok);
    assert.equal(py.rec_ok, false);
    assert.equal(refusalRecorded(custom, "demo", "item-1", "implementer", "run%2D2"), true);
    assert.equal(
      refusalRecorded(custom, "demo", "item-1", "implementer", "wrong-file"),
      py.rec_wrong,
    );

    const goodRow = JSON.stringify(rows[3]) + "\n";
    writeFileSync(custom, goodRow);
    const before = scanRefusals(custom, "demo", "item-1", "implementer", "run%2D2");
    writeFileSync(custom, "{bad json\n" + goodRow);
    const pyCorrupt = pyJson(
      `import json, sys
sys.path.insert(0, sys.argv[1])
import orch, orch_failure
print(json.dumps(orch_failure._refusal_run_recorded(orch, json.loads(sys.argv[2]), "demo", "item-1", "implementer", "run%2D2")))`,
      custom,
    );
    assert.equal(refusalRecorded(custom, "demo", "item-1", "implementer", "run%2D2"), pyCorrupt);
    assert.equal(pyCorrupt, true);
    assert.deepEqual(scanRefusals(custom, "demo", "item-1", "implementer", "run%2D2"), before);
  } finally {
    rmSync(box.dir, { recursive: true, force: true });
  }
});

void test("openTarget enforces F3/F8 guards and appendRow seals and deduplicates on custom ledger", () => {
  const box = makeSandbox();
  try {
    const custom = join(box.home, "other.jsonl");
    const target = openTarget(box.dir, custom, box.env.assetsPath, box.env.env, true);
    assert.equal(target.real, custom);
    const row = {
      ts: "2026-06-15T12:00:00+00:00",
      event: "friction",
      repo: "demo",
      ref: "item-1",
      error_hash: "abc123",
      note: "caf\u00e9",
    };
    appendRow(target.real, row, box.env, target.limit, true);
    appendRow(target.real, row, box.env, target.limit, true);
    const lines = readFileSync(custom, "utf8").trim().split("\n");
    assert.equal(lines.length, 1);
    assert.ok((lines[0] ?? "").includes('"note":"caf\\u00e9"'));
    const parsed = JSON.parse(lines[0] ?? "{}") as Record<string, unknown>;
    assert.equal(parsed.host_id, HOST.trim());
    assert.equal(parsed.skill_version, "0.144.6");
    assert.equal(String(parsed.idempotency_key).length, 32);

    writeFileSync(custom + ".rollup", "{}");
    expectDefer(() => openTarget(box.dir, custom, box.env.assetsPath, box.env.env, true));
    rmSync(custom + ".rollup");

    writeFileSync(
      box.env.assetsPath,
      BASE_ASSETS + "preferences:\n  ledger:\n    repo_aliases:\n      old: new\n",
    );
    expectDefer(() => openTarget(box.dir, undefined, box.env.assetsPath, box.env.env, true));
    writeFileSync(box.env.assetsPath, BASE_ASSETS + "preferences:\n  ledger:\n    layout: split\n");
    expectDefer(() => openTarget(box.dir, undefined, box.env.assetsPath, box.env.env, true));
    writeFileSync(
      box.env.assetsPath,
      BASE_ASSETS + "harnesses:\n  codex:\n    preferences:\n      ledger: {}\n",
    );
    assert.equal(
      openTarget(box.dir, undefined, box.env.assetsPath, box.env.env, true).real,
      box.ledger,
    );
  } finally {
    rmSync(box.dir, { recursive: true, force: true });
  }
});
