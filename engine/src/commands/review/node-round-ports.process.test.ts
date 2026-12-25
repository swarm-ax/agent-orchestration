// #617 B7a P4c: unit, integration, wire-node, and >=3,000-op differential e2e tests for
// nodeRoundPorts, nodeRecordPorts, GatePorts over gate-state.ts, retired identity fixed values,
// silent pre-write Defer guards, and followRound wiring in wire-node.ts.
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
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

import { parseAssets } from "../../core/assets.ts";
import { runNodePorted } from "../../slice-router/wire-node.ts";
import { recordGate } from "../ledger/gate-state.ts";
import type { Gate } from "../ledger/gate-state.ts";
import { parseReviewRound } from "../shared/namespace.ts";
import {
  nodeGatePorts,
  nodeRecordPorts,
  nodeRoundPorts,
  nowIso,
  reportStorePossible,
} from "./node-round-ports.ts";
import { Defer } from "./report-text.ts";
import { runReviewRound } from "./review-round.ts";
import type { Row } from "./projection.ts";

const ROOT = realpathSync(new URL("../../../../", import.meta.url).pathname);
const SCRIPTS = join(ROOT, "skills/agent-orchestration/scripts");
const TEMP = realpathSync(mkdtempSync(join(tmpdir(), "ao-p4c-")));
after(() => rmSync(TEMP, { recursive: true, force: true }));

const BASE_GIT_ENV: Record<string, string> = {
  PATH: process.env.PATH ?? "/usr/bin:/bin",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_AUTHOR_NAME: "T",
  GIT_AUTHOR_EMAIL: "t@example.invalid",
  GIT_COMMITTER_NAME: "T",
  GIT_COMMITTER_EMAIL: "t@example.invalid",
  LC_ALL: "C.UTF-8",
};

function makeRepo(name: string): { cwd: string; base: string; head: string; head2: string } {
  const cwd = join(TEMP, name);
  mkdirSync(cwd, { recursive: true });
  const git = (...args: string[]) => {
    const res = spawnSync("git", args, { cwd, env: BASE_GIT_ENV, encoding: "utf8" });
    assert.equal(res.status, 0, res.stderr);
    return res.stdout.trim();
  };
  git("init", "-b", "main");
  writeFileSync(join(cwd, "AGENTS.md"), "- Repo-name: demo\n");
  writeFileSync(join(cwd, "app.ts"), "export const v = 1;\n");
  git("add", ".");
  git("commit", "-m", "base");
  const base = git("rev-parse", "HEAD");
  writeFileSync(join(cwd, "app.ts"), "export const v = 2;\n");
  git("add", ".");
  git("commit", "-m", "c1");
  const head = git("rev-parse", "HEAD");
  writeFileSync(join(cwd, "app.ts"), "export const v = 3;\n");
  git("add", ".");
  git("commit", "-m", "c2");
  const head2 = git("rev-parse", "HEAD");
  return { cwd, base, head, head2 };
}

function makeSandbox(name: string, assetsText = "") {
  const dir = join(TEMP, `sb-${name}`);
  const home = join(dir, "home");
  const cfg = join(home, ".config/agent-orchestration");
  mkdirSync(cfg, { recursive: true });
  const assets = join(cfg, "assets.yaml");
  const ledger = join(cfg, "ledger.jsonl");
  writeFileSync(assets, assetsText);
  writeFileSync(ledger, "");
  const env: Record<string, string> = {
    ...BASE_GIT_ENV,
    HOME: home,
    XDG_STATE_HOME: join(home, "state"),
    AGENT_ORCHESTRATION_ASSETS: assets,
    AO_HOST_ID: "host-p4c",
    AO_LEDGER_INDEX: "0",
    AO_NO_DAEMON: "1",
    PYTHONDONTWRITEBYTECODE: "1",
  };
  return { dir, home, assets, ledger, env };
}

function parsedNs(argv: readonly string[], cwd: string, home: string): Row {
  const res = parseReviewRound(["review-round", ...argv], { cwd, home });
  assert.equal(res.status, "ok", JSON.stringify(res));
  return res.namespace as Row;
}

function readRows(path: string): Row[] {
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8")
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => {
      const { idempotency_key: _key, ...rest } = JSON.parse(line) as Row;
      return rest;
    });
}

function readGateState(ledger: string): unknown {
  const file = `${ledger}.gates.json`;
  return existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : undefined;
}

const PY_ORACLE = `
import contextlib, io, json, os, sys, types
sys.path.insert(0, ${JSON.stringify(SCRIPTS)})
import orch

def run_one(req):
    argv = req["argv"]
    cwd = req["cwd"]
    env = req["env"]
    prev_cwd = os.getcwd()
    saved_env = {k: os.environ.get(k) for k in env}
    try:
        os.chdir(cwd)
        for k, v in env.items():
            if v is None:
                os.environ.pop(k, None)
            else:
                os.environ[k] = v
        out = io.StringIO()
        err = io.StringIO()
        rc = 0
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            try:
                rc = orch.main(argv)
            except SystemExit as exc:
                rc = exc.code if isinstance(exc.code, int) else 1
        return {"rc": rc, "stdout": out.getvalue(), "stderr": err.getvalue()}
    finally:
        os.chdir(prev_cwd)
        for k, v in saved_env.items():
            if v is None:
                os.environ.pop(k, None)
            else:
                os.environ[k] = v

for line in sys.stdin:
    req = json.loads(line)
    sys.stdout.write(json.dumps(run_one(req)) + "\\n")
    sys.stdout.flush()
`;

void test("nodeGatePorts writes gate index and appends hold/resolution rows over gate-state.ts", () => {
  const sb = makeSandbox("gate-ports");
  const printed: string[] = [];
  const assets = { map: new Map(), text: "" };
  const ports = nodeGatePorts(sb.ledger, assets, sb.env, sb.dir, (line) => printed.push(line));
  const gate: Gate = {
    gate: "review-round",
    label: "PR-42",
    repo: () => "demo",
    now: () => ({ stamp: "2026-12-25T10:00:00+00:00", micros: 1_798_192_800_000_000 }),
    inputs: () => new Map([["round", 1]]),
    retryAfter: null,
    grants: new Map(),
  };
  recordGate(ports, gate, { reason: "dirty-range" });
  assert.ok(existsSync(`${sb.ledger}.gates.json`));
  const heldRows = readRows(sb.ledger);
  assert.equal(heldRows.length, 2);
  assert.equal(heldRows[0]?.event, "gate");
  assert.equal(heldRows[0]?.reason, "dirty-range");
  assert.equal(heldRows[1]?.event, "friction");
  assert.equal(heldRows[1]?.signature, "rejection:review-round:dirty-range");
  recordGate(ports, gate, null);
  assert.equal(existsSync(`${sb.ledger}.gates.json`), false);
  const clearedRows = readRows(sb.ledger);
  assert.equal(clearedRows.length, 3);
  assert.equal(clearedRows[2]?.event, "gate");
  assert.equal(clearedRows[2]?.reason, "resolved-unchanged");
  assert.deepEqual(printed, []);
});

void test("nowIso and reportStorePossible honor strict ISO timestamps and evidence_store settings", () => {
  assert.equal(nowIso("2026-12-25T10:00:00Z"), "2026-12-25T10:00:00+00:00");
  assert.match(nowIso(undefined), /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}[+-]\d{2}:\d{2}$/);
  assert.throws(() => nowIso("2026-12-25"), Defer);
  assert.throws(() => nowIso("not-a-date"), Defer);

  const emptyBin = join(TEMP, "empty-bin");
  mkdirSync(emptyBin, { recursive: true });
  const fakeBin = join(TEMP, "fake-bin");
  mkdirSync(fakeBin, { recursive: true });
  const binPath = join(fakeBin, "swarmready");
  writeFileSync(binPath, "#!/bin/sh\nexit 0\n");
  chmodSync(binPath, 0o755);

  const parse = (text: string) => {
    const loaded = parseAssets(text, "assets.yaml");
    assert.ok(loaded.ok);
    return { map: loaded.assets, text };
  };
  assert.equal(reportStorePossible(parse(""), { PATH: emptyBin }), false);
  assert.equal(reportStorePossible(parse(""), { PATH: fakeBin }), true);
  assert.equal(
    reportStorePossible(parse("preferences:\n  evidence_store:\n    enabled: false\n"), {
      PATH: fakeBin,
    }),
    false,
  );
  assert.equal(
    reportStorePossible(parse("preferences:\n  evidence_store:\n    enabled: true\n"), {
      PATH: emptyBin,
    }),
    true,
  );
});

void test("retired identity fixed values and nodeRecordPorts defaults are safe without heavy identity", () => {
  const repo = makeRepo("retired-id");
  const sb = makeSandbox("retired-id");
  const ns = parsedNs(
    ["--ref", "PR-7", "--self", "--run-id", "s1", "--repo-dir", repo.cwd, "--ledger", sb.ledger],
    repo.cwd,
    sb.home,
  );
  const out: string[] = [];
  const ports = nodeRoundPorts(ns, { env: sb.env, cwd: repo.cwd, print: (l) => out.push(l) });
  assert.equal(ports.admissionHold("demo", sb.ledger), undefined);
  assert.equal(ports.cap, undefined);
  const rec = nodeRecordPorts(
    {
      path: sb.ledger,
      record: { event: "self-review", repo: "demo", ref: "PR-7", run_id: "s1" },
      now: "2026-12-25T10:00:00+00:00",
      selfLimit: 2,
      aliases: new Map(),
      options: { max_rounds: 3, max_self_passes: 2, stop_on_regression: true },
      adjudicate: false,
      coordinates: { base: null, head: null },
    },
    {
      a: ns,
      repoDir: repo.cwd,
      repo: "demo",
      assets: { map: new Map(), text: "" },
      env: sb.env,
      cwd: repo.cwd,
      print: (l) => out.push(l),
      retry: () => "retry",
    },
  );
  assert.equal(rec.admit(), undefined);
  assert.equal(rec.shadowMatch({}, true, "review-round"), true);
  assert.equal(rec.shadowMatch({}, false, "review-round"), false);
  assert.equal(rec.cap.unresolvedSlot(true), false);
  assert.equal(rec.cap.unresolvedSlot(false), false);
});

void test("unported flags defer silently before any lock, write, gate state, or output", () => {
  const repo = makeRepo("silent-defers");
  const cases: readonly [string, readonly string[]][] = [
    ["--adjudicate", ["--ref", "PR-1", "--run-id", "r1", "--result", "clean", "--adjudicate"]],
    [
      "--dirty",
      [
        "--ref",
        "PR-2",
        "--run-id",
        "r1",
        "--result",
        "clean",
        "--base",
        repo.base,
        "--head",
        repo.head,
        "--evidence",
        "ev1",
        "--dirty",
      ],
    ],
    [
      "--merge-from",
      [
        "--ref",
        "PR-3",
        "--run-id",
        "r1",
        "--result",
        "clean",
        "--base",
        repo.base,
        "--head",
        repo.head,
        "--evidence",
        "ev1",
        "--merge-from",
        repo.head,
      ],
    ],
    ["--cap", ["--ref", "PR-4", "--cap"]],
    ["--close-and-redesign", ["--ref", "PR-5", "--close-and-redesign"]],
    [
      "--resolves",
      ["--ref", "PR-6", "--run-id", "r1", "--result", "clean", "--resolves", "r0"],
    ],
    [
      "--idempotency-key",
      ["--ref", "PR-7", "--self", "--run-id", "s1", "--idempotency-key", "abc123"],
    ],
    ["--forge-state", ["--ref", "PR-8", "--run-id", "r1", "--forge-state", join(TEMP, "fs.json")]],
    ["--land", ["--ref", "PR-9", "--run-id", "r1", "--land", "--adapter", "github"]],
    ["--brief", ["--ref", "PR-10", "--brief"]],
    ["--text-only", ["--ref", "PR-11", "--text-only"]],
  ];

  for (const [label, argv] of cases) {
    const sb = makeSandbox(`defer-${label.replaceAll(/[^a-z0-9]/gi, "")}`);
    const full = [...argv, "--repo-dir", repo.cwd, "--ledger", sb.ledger];
    const ns = parsedNs(full, repo.cwd, sb.home);
    const snapshot = JSON.stringify(ns);
    const out: string[] = [];
    assert.throws(
      () =>
        runReviewRound(ns, nodeRoundPorts(ns, { env: sb.env, cwd: repo.cwd, print: (l) => out.push(l) })),
      Defer,
      label,
    );
    assert.deepEqual(out, [], label);
    assert.equal(JSON.stringify(ns), snapshot, label);
    assert.equal(readFileSync(sb.ledger, "utf8"), "", label);
    assert.equal(existsSync(`${sb.ledger}.reviews.lock.sqlite`), false, label);
    assert.equal(existsSync(`${sb.ledger}.write.lock.sqlite`), false, label);
    assert.equal(existsSync(`${sb.ledger}.gates.json`), false, label);
  }

  // Git-dirty checkout on r1 (clean args, dirty working tree) must also defer without writing.
  const dirtyRepo = makeRepo("git-dirty-r1");
  writeFileSync(join(dirtyRepo.cwd, "app.ts"), "export const v = 999;\n");
  const sbDirty = makeSandbox("defer-git-dirty");
  const dirtyArgs = [
    "--ref",
    "PR-12",
    "--run-id",
    "r1",
    "--result",
    "clean",
    "--base",
    dirtyRepo.base,
    "--head",
    dirtyRepo.head2,
    "--evidence",
    "ev1",
    "--repo-dir",
    dirtyRepo.cwd,
    "--ledger",
    sbDirty.ledger,
  ];
  const nsDirty = parsedNs(dirtyArgs, dirtyRepo.cwd, sbDirty.home);
  const outDirty: string[] = [];
  assert.throws(
    () =>
      runReviewRound(
        nsDirty,
        nodeRoundPorts(nsDirty, { env: sbDirty.env, cwd: dirtyRepo.cwd, print: (l) => outDirty.push(l) }),
      ),
    Defer,
  );
  assert.deepEqual(outDirty, []);
  assert.equal(readFileSync(sbDirty.ledger, "utf8"), "");
  assert.equal(existsSync(`${sbDirty.ledger}.gates.json`), false);
});

void test("wire-node runs review-round natively on supported forms and falls back on Defer", async () => {
  const repo = makeRepo("wire-node");
  const sb = makeSandbox("wire-node", "preferences:\n  runtime:\n    engine: ts\n");
  const noPyBin = join(TEMP, "no-py-bin");
  mkdirSync(noPyBin, { recursive: true });
  const pyMarker = join(TEMP, "wire-py-called");
  const pyShim = join(noPyBin, "python3");
  writeFileSync(pyShim, `#!/bin/sh\necho "$@" >> ${JSON.stringify(pyMarker)}\nexit 99\n`);
  chmodSync(pyShim, 0o755);

  const stdout: string[] = [];
  const stderr: string[] = [];
  const env = { ...sb.env, PATH: `${noPyBin}:${sb.env.PATH}` };
  const argv = [
    "review-round",
    "--ref",
    "PR-99",
    "--self",
    "--run-id",
    "s1",
    "--repo-dir",
    repo.cwd,
    "--ledger",
    sb.ledger,
    "--now",
    "2026-12-25T10:00:00Z",
  ];
  const rc = await runNodePorted(argv, {
    env,
    cwd: repo.cwd,
    stdout: (t) => stdout.push(t),
    stderr: (t) => stderr.push(t),
  });
  assert.equal(rc, 0, stderr.join(""));
  assert.equal(existsSync(pyMarker), false, "native path must not spawn Python");
  assert.ok(stdout.join("").includes("self-review: 1/2 for PR-99"));
  assert.equal(readRows(sb.ledger).length, 1);

  // Unported flag (--cap) must fall back to followRound without touching ledger beforehand.
  const sbCap = makeSandbox("wire-node-cap", "preferences:\n  runtime:\n    engine: ts\n");
  const capOut: string[] = [];
  const capErr: string[] = [];
  const capRc = await runNodePorted(
    ["review-round", "--ref", "PR-99", "--cap", "--repo-dir", repo.cwd, "--ledger", sbCap.ledger],
    {
      env: { ...sbCap.env, PATH: `${noPyBin}:${sbCap.env.PATH}` },
      cwd: repo.cwd,
      stdout: (t) => capOut.push(t),
      stderr: (t) => capErr.push(t),
    },
  );
  assert.equal(capRc, undefined, "unported form falls back to Python bridge");
  assert.equal(capOut.join(""), "");
  assert.equal(readFileSync(sbCap.ledger, "utf8"), "");
});

void test("differential e2e against Python orch.py review-round: >=3000 ops, <5% deferred, 0 divergences", () => {
  const repo = makeRepo("diff-e2e");
  const reportClean = join(TEMP, "rep-clean.md");
  writeFileSync(reportClean, "VERDICT: clean\n");
  const reportFind = join(TEMP, "rep-find.md");
  writeFileSync(
    reportFind,
    "VERDICT: findings\nFINDINGS: security=1\nITEMS: F1:security:real\n",
  );
  const reportBad = join(TEMP, "rep-bad.md");
  writeFileSync(reportBad, "VERDICT: bogus\n");

  const assetsVariants = [
    "",
    "preferences:\n  review:\n    max_rounds: 3\n    max_self_passes: 2\n",
    "preferences:\n  review:\n    max_rounds: 5\n    max_self_passes: 4\n    stop_on_regression: false\n",
    "preferences:\n  review:\n    max_rounds: 2\n    max_self_passes: 1\n    block_followups_before_cap: true\n",
    "preferences:\n  escalation:\n    findings: 2\n  review:\n    counterexample_advisory: off\n",
  ];
  const refNames = ["PR-1", "PR-2", "PR-10", "feat-x", "issue-42"];
  const results = ["clean", "findings", "regression", "design-gap"];
  const findingClasses = [
    [],
    ["--finding-class", "security=1"],
    ["--finding-class", "follow-up=2"],
    ["--finding-class", "accepted-risk=1"],
    ["--finding-class", "security=1", "--finding-class", "correctness=2"],
    ["--finding-class", "bad-class=1"],
  ];
  const nows = [
    "2026-12-25T10:00:00Z",
    "2026-12-25T11:15:30+02:00",
    "2026-12-25T05:00:00-05:00",
  ];

  // Deterministic LCG so CI runs identically every time.
  let seed = 0x617_4c_001;
  const next = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed;
  };
  const pick = <T>(arr: readonly T[]): T => arr[next() % arr.length] as T;

  const TOTAL_OPS = 3200;
  let validTotal = 0;
  let validDeferred = 0;
  let deferredFlagOps = 0;
  const divergences: string[] = [];

  // Spawn one persistent Python worker to evaluate all 3,200 ops fast.
  const requests: { argv: string[]; cwd: string; env: Record<string, string> }[] = [];
  const meta: {
    id: number;
    argv: string[];
    tsLedger: string;
    pyLedger: string;
    env: Record<string, string>;
    expectDeferFlag: boolean;
  }[] = [];

  for (let i = 0; i < TOTAL_OPS; i++) {
    const opDir = join(TEMP, `op-${i}`);
    const home = join(opDir, "home");
    const cfg = join(home, ".config/agent-orchestration");
    mkdirSync(cfg, { recursive: true });
    const assets = join(cfg, "assets.yaml");
    writeFileSync(assets, pick(assetsVariants));
    const pyLedger = join(cfg, "py.jsonl");
    const tsLedger = join(cfg, "ts.jsonl");
    writeFileSync(pyLedger, "");
    writeFileSync(tsLedger, "");
    const env: Record<string, string> = {
      ...BASE_GIT_ENV,
      HOME: home,
      XDG_STATE_HOME: join(home, "state"),
      AGENT_ORCHESTRATION_ASSETS: assets,
      AO_HOST_ID: "host-diff",
      AO_LEDGER_INDEX: "0",
      AO_NO_DAEMON: "1",
      PYTHONDONTWRITEBYTECODE: "1",
    };

    const ref = pick(refNames);
    const runId = `r${i % 17}`;
    const now = pick(nows);
    const bucket = i % 20;
    let args: string[];
    let expectDeferFlag = false;

    if (bucket < 6) {
      // Self-review (valid & invalid combos)
      args = ["--ref", ref, "--self", "--run-id", runId, "--now", now];
      if (bucket === 5 && next() % 3 === 0) args.push("--resolves", "r0");
      if (bucket === 5 && next() % 3 === 1) args.push("--from-report", reportClean);
    } else if (bucket < 14) {
      // Independent review-round (valid clean/findings/regression/design-gap)
      const result = pick(results);
      const fc = result === "clean" ? (next() % 2 === 0 ? [] : ["--finding-class", "follow-up=1"]) : pick(findingClasses);
      const head = next() % 2 === 0 ? repo.head : repo.head2;
      args = [
        "--ref",
        ref,
        "--run-id",
        runId,
        "--result",
        result,
        ...fc,
        "--base",
        repo.base,
        "--head",
        head,
        "--evidence",
        `ev-${i % 5}`,
        "--now",
        now,
      ];
    } else if (bucket < 17) {
      // Validation errors (missing run-id, bad repo-name, bad base/head, missing evidence, bad reviewer)
      const kind = next() % 5;
      if (kind === 0) args = ["--ref", ref, "--result", "clean", "--now", now];
      else if (kind === 1) args = ["--ref", ref, "--run-id", runId, "--repo-name", "bad/name", "--result", "clean"];
      else if (kind === 2) args = ["--ref", ref, "--run-id", runId, "--result", "clean", "--base", "deadbeef", "--head", repo.head, "--evidence", "ev"];
      else if (kind === 3) args = ["--ref", ref, "--run-id", runId, "--result", "clean", "--base", repo.base, "--head", repo.head];
      else args = ["--ref", ref, "--run-id", runId, "--reviewer", "not-a-pme", "--base", repo.base, "--head", repo.head, "--evidence", "ev"];
    } else if (bucket < 19) {
      // --from-report valid/invalid reports
      const rep = pick([reportClean, reportFind, reportBad]);
      args = [
        "--ref",
        ref,
        "--run-id",
        runId,
        "--from-report",
        rep,
        "--base",
        repo.base,
        "--head",
        repo.head,
        "--evidence",
        "ev-rep",
        "--now",
        now,
      ];
    } else {
      // Intentionally deferred unported flags (~5% of total corpus, excluded from valid-form rate)
      expectDeferFlag = true;
      const d = next() % 4;
      if (d === 0) args = ["--ref", ref, "--run-id", runId, "--result", "clean", "--adjudicate"];
      else if (d === 1) args = ["--ref", ref, "--cap"];
      else if (d === 2)
        args = [
          "--ref",
          ref,
          "--run-id",
          runId,
          "--result",
          "clean",
          "--base",
          repo.base,
          "--head",
          repo.head,
          "--evidence",
          "ev",
          "--dirty",
        ];
      else
        args = [
          "--ref",
          ref,
          "--run-id",
          runId,
          "--result",
          "clean",
          "--base",
          repo.base,
          "--head",
          repo.head,
          "--evidence",
          "ev",
          "--merge-from",
          repo.head,
        ];
    }

    const common = [...args, "--repo-dir", repo.cwd];
    const pyArgv = ["review-round", ...common, "--ledger", pyLedger];
    const tsArgv = [...common, "--ledger", tsLedger];
    requests.push({ argv: pyArgv, cwd: repo.cwd, env });
    meta.push({ id: i, argv: tsArgv, tsLedger, pyLedger, env, expectDeferFlag });
  }

  // Run TS side first, skipping Python only on deferred ops? No — run all 3,200 through Python too.
  const pyProc = spawnSync("python3", ["-B", "-c", PY_ORACLE], {
    input: requests.map((r) => JSON.stringify(r)).join("\n") + "\n",
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    timeout: 240_000,
    env: { ...BASE_GIT_ENV, PYTHONDONTWRITEBYTECODE: "1" },
  });
  assert.equal(pyProc.status, 0, pyProc.stderr);
  const pyLines = pyProc.stdout.trim().split("\n");
  assert.equal(pyLines.length, TOTAL_OPS);

  for (let i = 0; i < TOTAL_OPS; i++) {
    const m = meta[i]!;
    const py = JSON.parse(pyLines[i]!) as { rc: number; stdout: string; stderr: string };
    const tsOut: string[] = [];
    const parsed = parseReviewRound(["review-round", ...m.argv], {
      cwd: repo.cwd,
      home: m.env.HOME,
    });
    let deferred = false;
    let tsRc = 0;
    let tsStdout = "";
    try {
      if (parsed.status !== "ok") {
        deferred = true;
      } else {
        const ns = parsed.namespace as Row;
        tsRc = runReviewRound(ns, nodeRoundPorts(ns, { env: m.env, cwd: repo.cwd, print: (l) => tsOut.push(l) }));
        tsStdout = tsOut.map((l) => l + "\n").join("");
      }
    } catch (error) {
      if (!(error instanceof Defer)) throw error;
      deferred = true;
    }

    if (m.expectDeferFlag) {
      deferredFlagOps++;
      if (!deferred) divergences.push(`op ${i}: expected defer for ${m.argv.join(" ")}`);
      else if (tsOut.length > 0 || readFileSync(m.tsLedger, "utf8") !== "")
        divergences.push(`op ${i}: deferred op wrote output or ledger`);
      continue;
    }

    validTotal++;
    if (deferred) {
      validDeferred++;
      continue;
    }

    const pyNorm = py.stdout.replaceAll(m.pyLedger, "<LEDGER>");
    const tsNorm = tsStdout.replaceAll(m.tsLedger, "<LEDGER>");
    const pyRows = readRows(m.pyLedger);
    const tsRows = readRows(m.tsLedger);
    const pyGate = readGateState(m.pyLedger);
    const tsGate = readGateState(m.tsLedger);
    if (
      tsRc !== py.rc ||
      tsNorm !== pyNorm ||
      JSON.stringify(tsRows) !== JSON.stringify(pyRows) ||
      JSON.stringify(tsGate) !== JSON.stringify(pyGate)
    ) {
      if (divergences.length < 10) {
        divergences.push(
          `op ${i} (${m.argv.join(" ")}):\n  rc ts=${tsRc} py=${py.rc}\n  tsOut=${JSON.stringify(tsNorm)}\n  pyOut=${JSON.stringify(pyNorm)}\n  tsRows=${JSON.stringify(tsRows)}\n  pyRows=${JSON.stringify(pyRows)}\n  tsGate=${JSON.stringify(tsGate)}\n  pyGate=${JSON.stringify(pyGate)}`,
        );
      }
    }
  }

  const deferRate = validTotal === 0 ? 1 : validDeferred / validTotal;
  assert.ok(TOTAL_OPS >= 3000, `expected >=3000 ops, got ${TOTAL_OPS}`);
  assert.equal(divergences.length, 0, `divergences (${divergences.length}):\n${divergences.join("\n")}`);
  assert.ok(
    deferRate < 0.05,
    `valid defer rate ${(deferRate * 100).toFixed(2)}% >= 5% (${validDeferred}/${validTotal}, deferredFlags=${deferredFlagOps})`,
  );
});
