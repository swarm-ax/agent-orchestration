// #617 B7a P4c: >=3,000-op differential e2e against real Python orch.py review-round.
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
import { isMainThread, parentPort, Worker, workerData } from "node:worker_threads";

import { parseReviewRound } from "../shared/namespace.ts";
import { installImmutableGitMemo, pythonGitMemoSnippet } from "./diff-git-memo.process.test.ts";
import { nodeRoundPorts, runReviewRound, type Row } from "./entry.ts";
import { Defer } from "./report-text.ts";

const ROOT = realpathSync(new URL("../../../../", import.meta.url).pathname);
const SCRIPTS = join(ROOT, "skills/agent-orchestration/scripts");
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
const pyOracle = (repoRoot: string): string => `
import contextlib, io, json, os, sys
${pythonGitMemoSnippet(repoRoot)}
sys.path.insert(0, ${JSON.stringify(SCRIPTS)})
import orch
for line in sys.stdin:
    req = json.loads(line)
    prev_cwd = os.getcwd()
    saved = {k: os.environ.get(k) for k in req["env"]}
    try:
        os.chdir(req["cwd"])
        for k, v in req["env"].items(): os.environ[k] = v
        out, err = io.StringIO(), io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            try: rc = orch.main(req["argv"])
            except SystemExit as e: rc = e.code if isinstance(e.code, int) else 1
        sys.stdout.write(json.dumps({"rc": rc, "stdout": out.getvalue()}) + "\\n")
        sys.stdout.flush()
    finally:
        os.chdir(prev_cwd)
        for k, v in saved.items():
            if v is None: os.environ.pop(k, None)
            else: os.environ[k] = v
`;

type ShardData = {
  shard: number;
  count: number;
  temp: string;
  repo: { cwd: string; base: string; head: string; head2: string };
  reports: { clean: string; find: string; bad: string };
};
type OpMeta = {
  id: number;
  argv: string[];
  tsLedger: string;
  pyLedger: string;
  env: Record<string, string>;
  expectDefer: boolean;
};
type ShardResult = {
  validTotal: number;
  validDeferred: number;
  deferredFlags: number;
  reasons: [string, number][];
  divergences: string[];
};

const ASSETS = [
  "",
  "preferences:\n  review:\n    max_rounds: 3\n    max_self_passes: 2\n",
  "preferences:\n  review:\n    max_rounds: 5\n    max_self_passes: 4\n    stop_on_regression: false\n",
  "preferences:\n  review:\n    max_rounds: 2\n    max_self_passes: 1\n    block_followups_before_cap: true\n",
  "preferences:\n  escalation:\n    findings: 2\n  review:\n    counterexample_advisory: off\n",
];
const REFS = ["PR-1", "PR-2", "PR-10", "feat-x", "issue-42", "feat/x", "fix login"];
const RESULTS = ["clean", "findings", "regression", "design-gap"];
const CLASSES = [
  [],
  ["--finding-class", "security=1"],
  ["--finding-class", "follow-up=2"],
  ["--finding-class", "accepted-risk=1"],
  ["--finding-class", "security=1", "--finding-class", "correctness=2"],
  ["--finding-class", "bad-class=1"],
];
const NOWS = ["2026-12-25T10:00:00Z", "2026-12-25T11:15:30+02:00", "2026-12-25T05:00:00-05:00"];

const readRows = (p: string): Row[] =>
  !existsSync(p)
    ? []
    : readFileSync(p, "utf8")
        .split("\n")
        .filter((l) => l !== "")
        .map((l) => {
          const { idempotency_key: _k, ...rest } = JSON.parse(l) as Row;
          return rest;
        });
/** A TS row without the `paths` Python never writes (#618), after checking its shape and trigger. */
function withoutPaths({ paths, ...row }: Row): Row {
  if (paths === undefined) return row;
  const list = paths as string[];
  assert.ok(
    list.length > 0 && list.length <= 64 && list.every((p) => typeof p === "string" && p !== ""),
  );
  assert.deepEqual(list, [...new Set(list)].sort());
  assert.ok(row.event === "review-round" && row.result !== "clean");
  const classes = row.finding_classes as Record<string, number>;
  const blocking = ["regression-vs-base", "security", "data-loss", "false-pass", "hang"];
  assert.ok(blocking.some((kind) => (classes[kind] ?? 0) > 0));
  return row;
}

const readGate = (l: string): unknown =>
  existsSync(`${l}.gates.json`) ? JSON.parse(readFileSync(`${l}.gates.json`, "utf8")) : undefined;

function buildArgs(
  id: number,
  d: ShardData,
  next: () => number,
): { args: string[]; expectDefer: boolean } {
  const pick = <T>(arr: readonly T[]): T => arr[next() % arr.length] as T;
  const [ref, runId, now, bucket] = [pick(REFS), `r${id % 17}`, pick(NOWS), id % 20];
  const { base, head, head2 } = d.repo;
  if (bucket < 6) {
    const args = ["--ref", ref, "--self", "--run-id", runId, "--now", now];
    if (bucket === 5 && next() % 3 === 0) args.push("--resolves", "r0");
    if (bucket === 5 && next() % 3 === 1) args.push("--from-report", d.reports.clean);
    return { args, expectDefer: false };
  }
  if (bucket < 14) {
    const result = pick(RESULTS);
    const fc =
      result === "clean"
        ? next() % 2 === 0
          ? []
          : ["--finding-class", "follow-up=1"]
        : pick(CLASSES);
    const h = next() % 2 === 0 ? head : head2;
    return {
      args: [
        "--ref",
        ref,
        "--run-id",
        runId,
        "--result",
        result,
        ...fc,
        "--base",
        base,
        "--head",
        h,
        "--evidence",
        `ev-${id % 5}`,
        "--now",
        now,
      ],
      expectDefer: false,
    };
  }
  if (bucket < 17) {
    const k = next() % 5;
    const cases = [
      ["--ref", ref, "--result", "clean", "--now", now],
      ["--ref", ref, "--run-id", runId, "--repo-name", "bad/name", "--result", "clean"],
      [
        "--ref",
        ref,
        "--run-id",
        runId,
        "--result",
        "clean",
        "--base",
        "deadbeef",
        "--head",
        head,
        "--evidence",
        "ev",
      ],
      ["--ref", ref, "--run-id", runId, "--result", "clean", "--base", base, "--head", head],
      [
        "--ref",
        ref,
        "--run-id",
        runId,
        "--reviewer",
        "not-a-pme",
        "--base",
        base,
        "--head",
        head,
        "--evidence",
        "ev",
      ],
    ];
    return { args: cases[k] as string[], expectDefer: false };
  }
  if (bucket < 19) {
    const rep = pick([d.reports.clean, d.reports.find, d.reports.bad]);
    return {
      args: [
        "--ref",
        ref,
        "--run-id",
        runId,
        "--from-report",
        rep,
        "--base",
        base,
        "--head",
        head,
        "--evidence",
        "ev-rep",
        "--now",
        now,
      ],
      expectDefer: false,
    };
  }
  const range = [
    "--ref",
    ref,
    "--run-id",
    runId,
    "--result",
    "clean",
    "--base",
    base,
    "--head",
    head,
    "--evidence",
    "ev",
  ];
  const deferred = [
    ["--ref", ref, "--run-id", runId, "--result", "clean", "--adjudicate"],
    ["--ref", ref, "--cap"],
    [...range, "--dirty"],
    [...range, "--merge-from", head],
  ];
  return { args: pick(deferred), expectDefer: true };
}

function evalOp(
  m: OpMeta,
  cwd: string,
  py: { rc: number; stdout: string },
): { kind: "defer-flag" | "valid-defer" | "ok"; why?: string; div?: string } {
  const tsOut: string[] = [];
  const parsed = parseReviewRound(["review-round", ...m.argv], { cwd, home: m.env.HOME });
  let [deferred, why, tsRc, tsStdout] = [false, "", 0, ""];
  try {
    if (parsed.status !== "ok") {
      deferred = true;
      why = parsed.status;
    } else {
      const ns = parsed.namespace;
      tsRc = runReviewRound(
        ns,
        nodeRoundPorts(ns, { env: m.env, cwd, print: (l) => tsOut.push(l) }),
      );
      tsStdout = tsOut.map((l) => `${l}\n`).join("");
    }
  } catch (error) {
    if (!(error instanceof Defer)) throw error;
    deferred = true;
    why = error.message;
  }
  if (m.expectDefer) {
    const ok = deferred && tsOut.length === 0 && readFileSync(m.tsLedger, "utf8") === "";
    return { kind: "defer-flag", ...(ok ? {} : { div: `op ${m.id}: defer flag failed` }) };
  }
  if (deferred) return { kind: "valid-defer", why };
  const [pyN, tsN] = [
    py.stdout.replaceAll(m.pyLedger, "<L>"),
    tsStdout.replaceAll(m.tsLedger, "<L>"),
  ];
  const [pyR, tsR] = [readRows(m.pyLedger), readRows(m.tsLedger).map(withoutPaths)];
  const [pyG, tsG] = [readGate(m.pyLedger), readGate(m.tsLedger)];
  const same =
    tsRc === py.rc &&
    tsN === pyN &&
    JSON.stringify(tsR) === JSON.stringify(pyR) &&
    JSON.stringify(tsG) === JSON.stringify(pyG);
  return {
    kind: "ok",
    ...(same
      ? {}
      : {
          div: `op ${m.id}: rc=${tsRc}/${py.rc} out=${JSON.stringify(tsN)}!=${JSON.stringify(pyN)}`,
        }),
  };
}

function runShard(d: ShardData): ShardResult {
  let seed = (0x617_4c_001 + d.shard * 0x9e37_79b9) >>> 0;
  const next = () => ((seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0), seed);
  const reqs: { argv: string[]; cwd: string; env: Record<string, string> }[] = [];
  const meta: OpMeta[] = [];
  for (let j = 0; j < d.count; j++) {
    const id = d.shard * d.count + j;
    const home = join(d.temp, `s${d.shard}-op-${j}`, "home");
    const cfg = join(home, ".config/agent-orchestration");
    mkdirSync(cfg, { recursive: true });
    const [assets, pyLedger, tsLedger] = [
      join(cfg, "assets.yaml"),
      join(cfg, "py.jsonl"),
      join(cfg, "ts.jsonl"),
    ];
    writeFileSync(assets, ASSETS[next() % ASSETS.length] ?? "");
    writeFileSync(pyLedger, "");
    writeFileSync(tsLedger, "");
    const env: Record<string, string> = {
      ...BASE_ENV,
      HOME: home,
      XDG_STATE_HOME: join(home, "state"),
      AGENT_ORCHESTRATION_ASSETS: assets,
      AO_HOST_ID: "host-diff",
      AO_LEDGER_INDEX: "0",
      AO_NO_DAEMON: "1",
      PYTHONDONTWRITEBYTECODE: "1",
    };
    const { args, expectDefer } = buildArgs(id, d, next);
    const common = [...args, "--repo-dir", d.repo.cwd];
    reqs.push({ argv: ["review-round", ...common, "--ledger", pyLedger], cwd: d.repo.cwd, env });
    meta.push({
      id,
      argv: [...common, "--ledger", tsLedger],
      tsLedger,
      pyLedger,
      env,
      expectDefer,
    });
  }
  const pyProc = spawnSync("python3", ["-B", "-c", pyOracle(d.repo.cwd)], {
    input: `${reqs.map((r) => JSON.stringify(r)).join("\n")}\n`,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    timeout: 180_000,
    env: { ...BASE_ENV, PYTHONDONTWRITEBYTECODE: "1" },
  });
  assert.equal(pyProc.status, 0, pyProc.stderr);
  const pyLines = pyProc.stdout.trim().split("\n");
  assert.equal(pyLines.length, d.count);
  let [validTotal, validDeferred, deferredFlags] = [0, 0, 0];
  const reasons = new Map<string, number>();
  const divergences: string[] = [];
  const memo = installImmutableGitMemo(d.repo.cwd);
  try {
    for (let j = 0; j < d.count; j++) {
      const m = meta[j] as OpMeta;
      const py = JSON.parse(pyLines[j] ?? "") as { rc: number; stdout: string };
      const r = evalOp(m, d.repo.cwd, py);
      if (r.div !== undefined && divergences.length < 5) divergences.push(r.div);
      if (r.kind === "defer-flag") deferredFlags++;
      else {
        validTotal++;
        if (r.kind === "valid-defer") {
          validDeferred++;
          reasons.set(r.why ?? "", (reasons.get(r.why ?? "") ?? 0) + 1);
        }
      }
    }
    assert.ok(memo.stats.misses > 0 && memo.stats.hits > 0, JSON.stringify(memo.stats));
    assert.equal(memo.stats.invalidations, 0, "fixture repo must remain read-only");
  } finally {
    memo.restore();
  }
  return { validTotal, validDeferred, deferredFlags, reasons: [...reasons], divergences };
}

if (!isMainThread) {
  parentPort?.postMessage(runShard(workerData as ShardData));
} else {
  const TEMP = realpathSync(mkdtempSync(join(process.env.TMPDIR ?? "/tmp", "ao-p4c-diff-")));
  after(() => rmSync(TEMP, { recursive: true, force: true, maxRetries: 3 }));
  void test("differential e2e against Python orch.py review-round: >=3000 ops, <5% deferred, 0 divergences", async () => {
    const cwd = join(TEMP, "repo");
    mkdirSync(cwd, { recursive: true });
    const git = (...args: string[]) => {
      const res = spawnSync("git", args, { cwd, env: COMMIT_ENV, encoding: "utf8" });
      assert.equal(res.status, 0, res.stderr);
      return res.stdout.trim();
    };
    git("init", "-b", "main");
    writeFileSync(join(cwd, "AGENTS.md"), "## Orchestration\n- Repo-name: demo\n");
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
    const repo = { cwd, base, head, head2: git("rev-parse", "HEAD") };
    const reports = {
      clean: join(TEMP, "rep-clean.md"),
      find: join(TEMP, "rep-find.md"),
      bad: join(TEMP, "rep-bad.md"),
    };
    writeFileSync(reports.clean, "VERDICT: clean\n");
    writeFileSync(
      reports.find,
      "VERDICT: findings\nFINDINGS: security=1\nITEMS: F1:security:real\n",
    );
    writeFileSync(reports.bad, "VERDICT: bogus\n");
    const [shards, perShard] = [4, 800];
    const results = await Promise.all(
      Array.from(
        { length: shards },
        (_, shard) =>
          new Promise<ShardResult>((resolve, reject) => {
            const worker = new Worker(new URL(import.meta.url), {
              workerData: { shard, count: perShard, temp: TEMP, repo, reports } satisfies ShardData,
            });
            worker.once("message", (msg: ShardResult) => resolve(msg));
            worker.once("error", reject);
            worker.once("exit", (code) => {
              if (code !== 0) reject(new Error(`worker ${shard} exited ${code}`));
            });
          }),
      ),
    );
    const validTotal = results.reduce((s, r) => s + r.validTotal, 0);
    const validDeferred = results.reduce((s, r) => s + r.validDeferred, 0);
    const deferredFlags = results.reduce((s, r) => s + r.deferredFlags, 0);
    const divergences = results.flatMap((r) => r.divergences);
    const reasons = results.flatMap((r) => r.reasons);
    const totalOps: number = validTotal + deferredFlags;
    const deferRate = validTotal === 0 ? 1 : validDeferred / validTotal;
    console.log(
      `P4c differential: totalOps=${totalOps} validTotal=${validTotal} validDeferred=${validDeferred} (${(deferRate * 100).toFixed(2)}%) deferredFlags=${deferredFlags} divergences=${divergences.length}`,
    );
    assert.ok(totalOps >= 3000, `expected >=3000 ops, got ${totalOps}`);
    assert.equal(
      divergences.length,
      0,
      `divergences (${divergences.length}):\n${divergences.slice(0, 10).join("\n")}`,
    );
    assert.ok(
      deferRate < 0.05,
      `valid defer rate ${(deferRate * 100).toFixed(2)}% >= 5% (${validDeferred}/${validTotal}, reasons=${JSON.stringify(reasons)})`,
    );
  });
}
