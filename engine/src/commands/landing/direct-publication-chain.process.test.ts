import assert from "node:assert/strict";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { test, type TestContext } from "node:test";

import { PROCESS_HANG_TIMEOUT_MS } from "../../../tooling/process-timeout.fixture.ts";
import { spawnUtf8Exec, type Exec } from "../../core/entry.ts";
import { parseLandCheck } from "../shared/namespace.ts";
import * as p8 from "./entry-p8.ts";
import { landCheckCmd, nodeCompositorPorts } from "./entry-p9b.ts";
import {
  cleanRow,
  git,
  github,
  makeAdapter,
  makeRepoFixture,
  runPy,
} from "./node-compositor-fixture.test.ts";

export { cleanRow, landCheckCmd, runPy, spawnUtf8Exec };

const SCRIPTS = resolve(import.meta.dirname, "../../../../skills/agent-orchestration/scripts");
export const TARGET = "github.com/org/demo#7";
export const STALE = "existing";
export const ARCHIVE = ".archive-0000000000000001";
type Row = Readonly<Record<string, unknown>>;

export type DirectFx = {
  readonly dir: string;
  readonly repo: string;
  readonly assets: string;
  readonly base: string;
  readonly head: string;
  readonly adapterPath: string;
  readonly args: readonly string[];
  readonly bin: string;
  readonly calls: string;
  readonly env: Readonly<Record<string, string>>;
  readonly forgeState: string;
  readonly lateFinding: (runId?: string) => void;
  readonly lateCapAsk: () => void;
  readonly ledger: string;
  readonly lock: string;
  readonly native: (
    more?: Partial<Parameters<typeof landCheckCmd>[1]>,
  ) => ReturnType<typeof landCheckCmd>;
  readonly out: string;
  readonly python: (more?: Record<string, string>) => ReturnType<typeof runPy>;
  readonly receipt: string;
  readonly receiptText: () => string;
  readonly reset: (rows?: readonly Row[]) => void;
  readonly review: Row;
  readonly work: string;
  readonly writerLock: string;
};

export function makeDirectFixture(
  t: TestContext,
  opts: {
    mode?: "github" | "external" | "forge-state";
    mergedCheck?: string;
    advance?: boolean;
  } = {},
): DirectFx {
  const mode = opts.mode ?? "github";
  const checkLine =
    opts.mergedCheck === undefined ? "" : `- Merged-result check: ${opts.mergedCheck}\n`;
  const fx = makeRepoFixture(
    `## Orchestration\n- Repo-name: demo\n- Land: squash merge\n${checkLine}`,
  );
  const { dir, repo, assets, base, head } = fx;
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  let tip = base;
  if (opts.advance === true) {
    tip = git(repo, ["commit-tree", `${base}^{tree}`, "-p", base, "-m", "up"]);
    git(repo, ["update-ref", "refs/remotes/origin/main", tip]);
  }
  const [bin, work, out] = [join(dir, "bin"), join(dir, "work"), join(dir, "out")];
  for (const each of [bin, work, out]) mkdirSync(each);
  writeFileSync(assets, "  landing:\n    merge_queue: off\n", { flag: "a" });
  const calls = join(dir, "calls");
  const env: Record<string, string> = {
    ...github({ ...fx, base: tip, bin, calls }, false, true),
    AO_NO_DAEMON: "1",
    LANG: "C.UTF-8",
  };
  const [ledger, receipt] = [join(work, "ledger.jsonl"), join(out, "receipt")];
  const [lock, writerLock] = [ledger + ".reviews.lock.sqlite", ledger + ".write.lock.sqlite"];
  const forgeState = join(dir, "forge-state.json");
  const live = {
    repo: "github.com/org/demo",
    target: TARGET,
    base: tip,
    head,
    base_ref: "main",
    draft: false,
    merge_queue: false,
  };
  writeFileSync(forgeState, JSON.stringify(live));
  const adapterPath =
    mode === "external"
      ? makeAdapter(
          join(dir, "adapter"),
          `open(${JSON.stringify(calls)}, "a").write("adapter\\n")\nprint(open(${JSON.stringify(forgeState)}).read())`,
        )
      : "github";
  const args = [
    "--ref",
    TARGET,
    "--target",
    TARGET,
    "--repo",
    repo,
    "--repo-name",
    "demo",
    "--risk",
    "low",
    "--base",
    base,
    "--head",
    head,
    "--ledger",
    ledger,
    "--assets",
    assets,
    "--write-receipt",
    receipt,
    ...(mode === "forge-state" ? ["--forge-state", forgeState] : ["--adapter", adapterPath]),
  ];
  const review = cleanRow(TARGET, base, head, "r1");
  const reset = (rows: readonly Row[] = [review]) => {
    for (const path of [work, out]) {
      rmSync(path, { recursive: true, force: true });
      mkdirSync(path);
    }
    writeFileSync(calls, "");
    writeFileSync(receipt, STALE);
    writeFileSync(ledger, rows.map((row) => JSON.stringify(row) + "\n").join(""));
  };
  const native: DirectFx["native"] = (more = {}) =>
    landCheckCmd(["land-check", ...args], {
      cwd: repo,
      env: { ...env, ...more.env },
      ...(more.exec ? { exec: more.exec } : {}),
      ...(more.private ? { private: more.private } : {}),
    });
  const python: DirectFx["python"] = (more = {}) => runPy(args, repo, { ...env, ...more });
  const receiptText = () => readFileSync(receipt, "utf8");
  const lateFinding = (runId = "late-block") => {
    const res = spawnUtf8Exec({
      file: "python3",
      args: [
        join(SCRIPTS, "orch.py"),
        "review-round",
        "--ref",
        TARGET,
        "--ledger",
        ledger,
        "--assets",
        assets,
        "--run-id",
        runId,
        "--result",
        "findings",
        "--finding-class",
        "false-pass=1",
        "--evidence",
        "late",
        "--repo-name",
        "demo",
        "--repo-dir",
        repo,
        "--base",
        base,
        "--head",
        head,
      ],
      cwd: repo,
      env: { ...env, AO_ENGINE: "python" },
      timeoutMs: PROCESS_HANG_TIMEOUT_MS,
      input: new Uint8Array(),
    });
    assert.ok(res.kind === "exit" && res.status === 0, JSON.stringify(res));
  };
  const lateCapAsk = () => {
    const code = `import sys
sys.path.insert(0, ${JSON.stringify(SCRIPTS)})
import orch
base = orch._sibling_module("orch_landing_base")
with base.reviews_lock(orch, ${JSON.stringify(ledger)}):
    orch._append_ledger(${JSON.stringify(ledger)}, {"event": "review-cap", "repo": "demo", "ref": ${JSON.stringify(TARGET)}, "decision": "ask"})
`;
    const res = spawnUtf8Exec({
      file: "python3",
      args: ["-c", code],
      cwd: repo,
      env: { ...env, AO_ENGINE: "python" },
      timeoutMs: PROCESS_HANG_TIMEOUT_MS,
      input: new Uint8Array(),
    });
    assert.ok(res.kind === "exit" && res.status === 0, JSON.stringify(res));
  };
  return {
    ...fx,
    adapterPath,
    args,
    bin,
    calls,
    env,
    forgeState,
    lateFinding,
    lateCapAsk,
    ledger,
    lock,
    native,
    out,
    python,
    receipt,
    receiptText,
    reset,
    review,
    work,
    writerLock,
  };
}

export function lastPolicyBlobIndex(run: (exec: Exec) => void): number {
  const calls: string[] = [];
  run((req) => {
    calls.push(req.args.join(" "));
    return spawnUtf8Exec(req);
  });
  const at = calls.findLastIndex(
    (c) => c.includes("ls-tree") && c.endsWith("-- .agents AGENTS.md"),
  );
  assert.ok(at >= 0, `no policy blob ls-tree call in ${JSON.stringify(calls)}`);
  return at;
}

export function runDirectChain(
  fx: DirectFx,
  exec?: Exec,
  envMore?: Record<string, string>,
): { rc: number; lines: string[]; chainRows: Row[] } {
  const parsed = parseLandCheck(["land-check", ...fx.args], {
    cwd: fx.repo,
    home: fx.env["HOME"],
  });
  assert.equal(parsed.status, "ok");
  const lines: string[] = [];
  const env = {
    cwd: fx.repo,
    env: { ...fx.env, ...envMore },
    out: (l: string) => void lines.push(l),
    ...(exec ? { exec } : {}),
  };
  const basePorts = nodeCompositorPorts(env);
  const ports: typeof basePorts = {
    ...basePorts,
    reviewEvidence: (c, cr, em) => {
      const ev = basePorts.reviewEvidence(c, cr, em);
      return typeof ev === "number" ? ev : { ...ev, chain: { merges: [fx.base] } };
    },
  };
  const rc = p8.landCheckCmd({ ...parsed.namespace }, ports);
  const rows = readFileSync(fx.ledger, "utf8")
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Row);
  return { rc, lines, chainRows: rows.filter((r) => r["event"] === "merge-review-chain") };
}

void test("direct path with merge chain: post-append finding holds, reuse verifies current ledger, missing row re-appends", async (t) => {
  const runChain = (fx: DirectFx, exec?: Exec) => runDirectChain(fx, exec);
  const atBlob = (fx: DirectFx, inject: () => void) => {
    fx.reset();
    const at = lastPolicyBlobIndex((exec) => void runChain(fx, exec));
    fx.reset();
    let [i, fired] = [0, false];
    const out = runChain(fx, (req) => {
      if (i++ === at && !fired) {
        fired = true;
        inject();
      }
      return spawnUtf8Exec(req);
    });
    assert.ok(fired);
    return out;
  };
  await t.test("stable merge chain appends once and publishes", () => {
    const fx = makeDirectFixture(t, { mode: "forge-state" });
    fx.reset();
    const { rc, chainRows } = runChain(fx);
    assert.equal(rc, 0);
    assert.equal(chainRows.length, 1);
    assert.notEqual(fx.receiptText(), STALE);
  });
  await t.test(
    "late Python review-round finding after chain append holds without replacing receipt",
    () => {
      const fx = makeDirectFixture(t, { mode: "forge-state" });
      const { rc, lines, chainRows } = atBlob(fx, () => fx.lateFinding("late-chain-block"));
      assert.equal(rc, 3, lines.join("\n"));
      assert.ok(
        lines.some((l) => l.includes("review findings: late-chain-block")),
        lines.join("\n"),
      );
      assert.equal(chainRows.length, 1);
      assert.equal(fx.receiptText(), STALE);
    },
  );
  await t.test(
    "benign relevant change after chain append redecides without duplicating chain row",
    () => {
      const fx = makeDirectFixture(t, { mode: "forge-state" });
      const { rc, chainRows } = atBlob(fx, () =>
        writeFileSync(
          fx.ledger,
          JSON.stringify(cleanRow(TARGET, fx.base, fx.head, "r-benign")) + "\n",
          { flag: "a" },
        ),
      );
      assert.equal(rc, 0);
      assert.equal(chainRows.length, 1);
      assert.notEqual(fx.receiptText(), STALE);
    },
  );
  await t.test(
    "rewriting ledger without the previous chain row re-appends instead of skipping",
    () => {
      const fx = makeDirectFixture(t, { mode: "forge-state" });
      fx.reset();
      const initial = readFileSync(fx.ledger, "utf8");
      const { rc, chainRows } = atBlob(fx, () => {
        writeFileSync(fx.ledger + ".tmp", initial);
        renameSync(fx.ledger + ".tmp", fx.ledger);
      });
      assert.equal(rc, 0);
      assert.equal(chainRows.length, 1);
      assert.notEqual(fx.receiptText(), STALE);
    },
  );
});
