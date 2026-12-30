// #617 B7a P5: >=3,000-op differential e2e against real Python orch.py review-round (--cap, --resolves, #1117).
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
import { after, test } from "node:test";
import { isMainThread, parentPort, Worker, workerData } from "node:worker_threads";

import { refIdentity } from "../ledger/attempt.ts";
import { parseReviewRound } from "../shared/namespace.ts";
import { installImmutableGitMemo, pythonGitMemoSnippet } from "./diff-git-memo.process.test.ts";
import { nodeRoundCapPorts, runReviewRound, type Row } from "./entry.ts";
import { Defer } from "./report-text.ts";

const join = (...parts: string[]) => parts.join("/").replaceAll("//", "/");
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
  catalog: string;
  repo: { cwd: string; base: string; head: string; head2: string };
};
type OpMeta = {
  id: number;
  argv: string[];
  tsLedger: string;
  pyLedger: string;
  env: Record<string, string>;
  expectDefer: boolean;
  seedText: string;
};
type EvalRes = { kind: "defer-flag" | "valid-defer" | "ok"; why?: string; div?: string };
type ShardResult = {
  validTotal: number;
  validDeferred: number;
  deferredFlags: number;
  reasons: [string, number][];
  divergences: string[];
};

const ASSETS = [
  "preferences:\n  review:\n    max_rounds: 1\n    on_cap: final-review\n",
  "preferences:\n  review:\n    max_rounds: 1\n    on_cap: ask\n",
  "preferences:\n  review:\n    max_rounds: 1\n    on_cap: close-and-redesign\n",
  "preferences:\n  review:\n    max_rounds: 2\n    on_cap: final-review\n",
];
const REFS = ["PR-1", "PR-2", "PR-11", "feat-a", "issue-7"];
const NOWS = ["2026-12-25T10:00:00Z", "2026-12-25T11:30:00+02:00", "2026-12-25T06:00:00-05:00"];
const TEST_CATALOG = "models:\n  - {id: impl-a, family: fam-a}\n  - {id: rev-b, family: fam-b}\n";

const readRows = (p: string): Row[] =>
  !existsSync(p)
    ? []
    : readFileSync(p, "utf8")
        .split("\n")
        .filter((l) => l !== "")
        .map((l) => {
          const { idempotency_key: _k, cycle: _c, ref_shadow: _s, ...rest } = JSON.parse(l) as Row;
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

function seedLines(bucket: number, ref: string, d: ShardData): string {
  const { base, head } = d.repo;
  const id = refIdentity("demo", ref);
  const r1: Row = {
    event: "review-round",
    repo: "demo",
    ref,
    run_id: "r1",
    role: "reviewer",
    result: "findings",
    finding_classes: { security: 1 },
    base,
    head,
    dirty: false,
    charge_v1: 1,
    evidence: ["ev1"],
    ts: "2026-12-25T09:00:00+00:00",
    ref_identity: id,
  };
  const capRow: Row = {
    event: "review-cap",
    repo: "demo",
    ref,
    decision: "final-review",
    base,
    head,
    cycle: "cy-seed-1",
    worker_run: "final-1",
    ts: "2026-12-25T09:05:00+00:00",
    ref_identity: id,
  };
  const finalRow: Row = {
    event: "review-round",
    repo: "demo",
    ref,
    run_id: "final-1",
    role: "reviewer",
    result: "clean",
    provider: "openai",
    model: "rev-b",
    effort: "high",
    family: "fam-b",
    implementer: "impl-a",
    author_family: "fam-a",
    base,
    head,
    dirty: false,
    evidence: ["ev-fin"],
    cap_decision: "land",
    exact_run: true,
    ts: "2026-12-25T09:10:00+00:00",
    ref_identity: id,
  };
  if (bucket < 3) return "";
  if (bucket < 9) return `${JSON.stringify(r1)}\n`;
  if (bucket < 14) return `${JSON.stringify(r1)}\n${JSON.stringify(capRow)}\n`;
  return `${JSON.stringify(r1)}\n${JSON.stringify(capRow)}\n${JSON.stringify(finalRow)}\n`;
}

function buildOp(id: number, d: ShardData, next: () => number) {
  const pick = <T>(arr: readonly T[]): T => arr[next() % arr.length] as T;
  const [ref, now, bucket] = [pick(REFS), pick(NOWS), id % 20];
  const { base, head, head2 } = d.repo;
  const seedText = seedLines(bucket, ref, d);
  const fin =
    `--ref ${ref} --run-id final-1 --reviewer openai:rev-b@high --implementer impl-a --base ${base} --head ${head}`.split(
      " ",
    );
  if (bucket < 3) {
    const args =
      bucket === 0
        ? ["--ref", ref, "--cap", "--now", now]
        : bucket === 1
          ? ["--ref", ref, "--close-and-redesign", "--now", now]
          : ["--ref", ref, "--cap", "--run-id", "r9", "--now", now];
    return { args, expectDefer: false, seedText };
  }
  if (bucket < 9) {
    const cases = [
      ["--ref", ref, "--cap", "--now", now],
      ["--ref", ref, "--cap", "--base", base, "--head", head, "--now", now],
      ["--ref", ref, "--cap", "--close-and-redesign", "--now", now],
      [
        "--ref",
        ref,
        "--run-id",
        "r2",
        "--result",
        "clean",
        "--base",
        base,
        "--head",
        head,
        "--evidence",
        "ev2",
        "--resolves",
        next() % 2 === 0 ? "r1" : "r-nope",
        "--now",
        now,
      ],
    ];
    return { args: cases[next() % 4] as string[], expectDefer: false, seedText };
  }
  if (bucket < 14) {
    const cases = [
      [
        ...fin,
        "--result",
        "clean",
        "--evidence",
        "ev-fin",
        ...(next() % 2 === 0 ? ["--resolves", "r1"] : []),
        "--now",
        now,
      ],
      [
        ...fin,
        "--result",
        "findings",
        "--finding-class",
        next() % 2 === 0 ? "security=1" : "follow-up=1",
        "--evidence",
        "ev-fin",
        "--now",
        now,
      ],
      [
        "--ref",
        ref,
        "--run-id",
        "wrong-run",
        "--result",
        "clean",
        "--base",
        base,
        "--head",
        head,
        "--evidence",
        "ev-x",
        "--now",
        now,
      ],
      ["--ref", ref, "--cap", "--close-and-redesign", "--now", now],
    ];
    return { args: cases[next() % 4] as string[], expectDefer: false, seedText };
  }
  if (bucket < 19) {
    const cases = [
      [...fin, "--result", "clean", "--evidence", "ev-fin", "--resolves", "r1", "--now", now],
      [...fin, "--result", "clean", "--evidence", "ev-MISMATCH", "--resolves", "r1", "--now", now],
      [...fin, "--result", "clean", "--evidence", "ev-fin", "--resolves", "r-bad", "--now", now],
      ["--ref", ref, "--cap", "--base", base, "--head", head2, "--now", now],
    ];
    return { args: cases[next() % 4] as string[], expectDefer: false, seedText };
  }
  const deferred = [
    ["--ref", ref, "--cap", "--idempotency-key", "k1"],
    ["--ref", ref, "--run-id", "r1", "--result", "clean", "--adjudicate"],
    ["--ref", ref, "--brief"],
  ];
  return { args: pick(deferred), expectDefer: true, seedText: "" };
}

function evalOp(m: OpMeta, cwd: string, py: { rc: number; stdout: string }): EvalRes {
  const tsOut: string[] = [];
  const parsed = parseReviewRound(["review-round", ...m.argv], { cwd, home: m.env.HOME });
  let [deferred, why, tsRc, tsStdout] = [false, "", 0, ""];
  try {
    if (parsed.status !== "ok") [deferred, why] = [true, parsed.status];
    else {
      const ns = parsed.namespace;
      tsRc = runReviewRound(
        ns,
        nodeRoundCapPorts(ns, { env: m.env, cwd, print: (l) => tsOut.push(l) }),
      );
      tsStdout = tsOut.map((l) => `${l}\n`).join("");
    }
  } catch (error) {
    if (!(error instanceof Defer)) throw error;
    [deferred, why] = [true, error.message];
  }
  if (m.expectDefer) {
    const ok =
      deferred &&
      tsOut.length === 0 &&
      readFileSync(m.tsLedger, "utf8") === m.seedText &&
      !existsSync(`${m.tsLedger}.reviews.lock.sqlite`);
    return { kind: "defer-flag", ...(ok ? {} : { div: `op ${m.id}: defer flag failed` }) };
  }
  if (deferred) return { kind: "valid-defer", why };
  const [pyN, tsN] = [
    py.stdout.replaceAll(m.pyLedger, "<L>"),
    tsStdout.replaceAll(m.tsLedger, "<L>"),
  ];
  const [pyR, tsR] = [readRows(m.pyLedger), readRows(m.tsLedger).map(withoutPaths)];
  const same = tsRc === py.rc && tsN === pyN && JSON.stringify(tsR) === JSON.stringify(pyR);
  return {
    kind: "ok",
    ...(same
      ? {}
      : {
          div: `op ${m.id} (${m.argv.slice(0, 6).join(" ")}): rc=${tsRc}/${py.rc} out=${JSON.stringify(tsN)}!=${JSON.stringify(pyN)} rows=${tsR.length}/${pyR.length}`,
        }),
  };
}

function runShard(d: ShardData): ShardResult {
  let seed = (0x617_50_001 + d.shard * 0x9e37_79b9) >>> 0;
  const next = () => ((seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0), seed);
  const [reqs, meta] = [
    [] as { argv: string[]; cwd: string; env: Record<string, string> }[],
    [] as OpMeta[],
  ];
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
    const { args, expectDefer, seedText } = buildOp(id, d, next);
    writeFileSync(assets, ASSETS[next() % ASSETS.length] ?? "");
    writeFileSync(pyLedger, seedText);
    writeFileSync(tsLedger, seedText);
    const env: Record<string, string> = {
      ...BASE_ENV,
      HOME: home,
      XDG_STATE_HOME: join(home, "state"),
      AGENT_ORCHESTRATION_ASSETS: assets,
      AO_HOST_ID: "host-p5-diff",
      AO_LEDGER_INDEX: "0",
      AO_NO_DAEMON: "1",
      PYTHONDONTWRITEBYTECODE: "1",
    };
    const common = [...args, "--repo-dir", d.repo.cwd, "--catalog", d.catalog];
    reqs.push({ argv: ["review-round", ...common, "--ledger", pyLedger], cwd: d.repo.cwd, env });
    meta.push({
      id,
      argv: [...common, "--ledger", tsLedger],
      tsLedger,
      pyLedger,
      env,
      expectDefer,
      seedText,
    });
  }
  const pyProc = spawnSync("python3", ["-B", "-c", pyOracle(d.repo.cwd)], {
    input: `${reqs.map((r) => JSON.stringify(r)).join("\n")}\n`,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    timeout: 240_000,
    env: { ...BASE_ENV, PYTHONDONTWRITEBYTECODE: "1" },
  });
  assert.equal(pyProc.status, 0, pyProc.stderr);
  const pyLines = pyProc.stdout.trim().split("\n");
  assert.equal(pyLines.length, d.count);
  let [validTotal, validDeferred, deferredFlags] = [0, 0, 0];
  const [reasons, divergences] = [new Map<string, number>(), [] as string[]];
  const memo = installImmutableGitMemo(d.repo.cwd);
  try {
    for (let j = 0; j < d.count; j++) {
      const m = meta[j] as OpMeta;
      const r = evalOp(
        m,
        d.repo.cwd,
        JSON.parse(pyLines[j] ?? "") as { rc: number; stdout: string },
      );
      if (r.div !== undefined && divergences.length < 10) divergences.push(r.div);
      if (r.kind === "defer-flag") deferredFlags++;
      else {
        validTotal++;
        if (r.kind === "valid-defer") {
          validDeferred++;
          const why = r.why ?? "";
          reasons.set(why, (reasons.get(why) ?? 0) + 1);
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
}

export function partitionShardIds(partition: number): number[] {
  return [partition * 2, partition * 2 + 1];
}

export function registerPartition(partition: number): void {
  const TEMP = realpathSync(mkdtempSync(join(process.env.TMPDIR ?? "/tmp", "ao-p5-diff-")));
  after(() => rmSync(TEMP, { recursive: true, force: true, maxRetries: 3 }));
  void test(`P5 differential partition ${partition}: 800 ops, <5% deferred, 0 divergences`, async () => {
    const [cwd, catalog] = [join(TEMP, "repo"), join(TEMP, "catalog.yaml")];
    mkdirSync(cwd, { recursive: true });
    writeFileSync(catalog, TEST_CATALOG);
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
    const shardIds = partitionShardIds(partition);
    const perShard = 400;
    const results = await Promise.all(
      shardIds.map(
        (shard) =>
          new Promise<ShardResult>((resolve, reject) => {
            const w = new Worker(new URL(import.meta.url), {
              workerData: { shard, count: perShard, temp: TEMP, catalog, repo } satisfies ShardData,
            });
            w.once("message", (msg: ShardResult) => resolve(msg));
            w.once("error", reject);
            w.once("exit", (code) => {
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
      `P5 differential: totalOps=${totalOps} validTotal=${validTotal} validDeferred=${validDeferred} (${(deferRate * 100).toFixed(2)}%) deferredFlags=${deferredFlags} divergences=${divergences.length}`,
    );
    assert.equal(totalOps, 800, `expected 800 ops, got ${totalOps}`);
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

if (isMainThread && import.meta.main) registerPartition(0);
