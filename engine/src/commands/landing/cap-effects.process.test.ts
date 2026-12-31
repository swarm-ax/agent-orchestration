import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";

import { refIdentity } from "../ledger/attempt.ts";
import { runReviewRoundCommand } from "../review/review-round-cli.ts";
import {
  assertEffectBudget,
  capEffects,
  cases,
  type Scenario,
} from "./cap-effects-fixture.test.ts";
import { landCheckCmd } from "./entry-p9b.ts";
import { findings, ref } from "./full-range-fixture.process.test.ts";

const orch = fileURLToPath(
  new URL("../../../../skills/agent-orchestration/scripts/orch.py", import.meta.url),
);
const now = "2026-12-31T22:00:00Z";
const routes = [
  "landing patch",
  "landing cycle",
  "landing authors",
  "review patch",
  "review cycle",
  "review authors",
] as const;
type Route = (typeof routes)[number];

function prepare(t: TestContext, route: Route, scenario: Scenario) {
  const isReview = route.startsWith("review");
  const isCycle = route.endsWith("cycle");
  const reviewVerdict = isReview && !isCycle;
  const claim = isReview ? "feature" : ref;
  const box = capEffects(t, scenario, route.endsWith("authors"), isCycle);
  const { fx, run, repo, env, newBase, newHead, oldHead } = box;
  const ledger = join(run, "ledger.jsonl");
  const assets = join(run, "state", "assets.yaml");
  const catalog = join(run, "state", "catalog.yaml");
  const forge = join(run, "forge");
  const ordinary = { ...fx.rounds(1, findings)[0], head: oldHead };
  const cap = fx.cap({
    base: isCycle ? newBase : fx.base,
    head: isCycle ? newHead : oldHead,
    worker_run: "final",
  });
  const final = {
    ...fx.first,
    head: oldHead,
    run_id: "final",
    implementer: "alpha",
    cap_decision: "land",
  };
  const rung = "local:beta@high";
  const selected = {
    repo: "demo",
    ref: claim,
    base: newBase,
    head: newHead,
    role: "reviewer",
    run_id: "selection",
    rung,
    ts: now,
  };
  const rows = (
    isCycle
      ? [ordinary, cap]
      : [
          ordinary,
          cap,
          final,
          ...(reviewVerdict
            ? [
                { ...selected, event: "select-receipt" },
                {
                  ...selected,
                  event: "select",
                  requested: rung,
                  risk: "low",
                  worker_run: "worker",
                  model: "beta",
                  provider: "local",
                  effort: "high",
                },
              ]
            : []),
        ]
  ).map((row) => ({
    ...row,
    ref: claim,
    ...(isReview ? { ref_identity: refIdentity("demo", claim) } : {}),
  }));
  const seed = rows.map((row) => JSON.stringify(row) + "\n").join("");
  const common = [
    "--ref",
    claim,
    "--repo-name",
    "demo",
    "--repo-dir",
    repo,
    "--base",
    newBase,
    "--head",
    newHead,
    "--ledger",
    ledger,
    "--assets",
    assets,
    "--catalog",
    catalog,
  ];
  const args = isReview
    ? [
        ...common,
        "--now",
        now,
        ...(reviewVerdict
          ? [
              "--run-id",
              "worker",
              "--implementer",
              "alpha",
              "--reviewer",
              rung,
              "--evidence",
              "ev",
              "--result",
              "clean",
            ]
          : ["--cap"]),
      ]
    : [
        ...common,
        "--target",
        ref,
        "--risk",
        "low",
        "--forge-state",
        forge,
        "--write-receipt",
        join(run, "receipt"),
      ];
  const request = { cwd: repo, env: { ...env, AO_REVIEWS_LOCK_TIMEOUT_MS: "250" } };
  function reset() {
    box.reset();
    writeFileSync(ledger, seed);
    writeFileSync(
      catalog,
      "models:\n  - {id: alpha, family: first, provider: local}\n  - {id: beta, family: second, provider: local}\n",
    );
    writeFileSync(
      forge,
      JSON.stringify({
        repo: "github.com/org/demo",
        target: ref,
        base: newBase,
        head: newHead,
        base_ref: "main",
        draft: false,
        merge_queue: false,
      }),
    );
  }
  return {
    ...box,
    reset,
    ledger,
    seed,
    native: () => {
      const old = process.env.TMPDIR;
      process.env.TMPDIR = env.TMPDIR;
      try {
        return isReview ? runReviewRoundCommand(args, request) : landCheckCmd(args, request);
      } finally {
        if (old === undefined) delete process.env.TMPDIR;
        else process.env.TMPDIR = old;
      }
    },
    python: () => {
      const command = isReview ? "review-round" : "land-check";
      const result = spawnSync("python3", [orch, command, ...args], {
        cwd: repo,
        env: { ...request.env, AO_ENGINE: "python" },
        encoding: "utf8",
        timeout: 35000,
      });
      assert.ifError(result.error);
      assert.notEqual(result.status, null, result.stderr);
      return { exitCode: result.status, stdout: result.stdout, stderr: result.stderr };
    },
  };
}

function appendedVerdicts({ ledger, seed }: ReturnType<typeof prepare>) {
  const contents = readFileSync(ledger, "utf8");
  assert.ok(contents.startsWith(seed), "replay changed existing records");
  return contents
    .slice(seed.length)
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Record<string, unknown>)
    .filter((row) => row.event === "review-round")
    .map(({ base, head, run_id, cap_decision }) => ({ base, head, run_id, cap_decision }));
}

function differential(t: TestContext, route: Route, scenario: Scenario) {
  const box = prepare(t, route, scenario);
  box.reset();
  const oracle = box.observe(box.python);
  const pythonVerdicts = appendedVerdicts(box);
  box.reset();
  const engine = box.observe(box.native);
  const fallbacks = engine.result.status === "defer" ? [box.observe(box.python)] : [];
  const hybrid = fallbacks[0]?.result ?? engine.result;
  const hybridVerdicts = appendedVerdicts(box);
  const summary = ({
    counts: { git, ...effects },
    objects,
    packs,
    locks,
    writes,
    scratchObjects,
    scratchPacks,
  }: typeof oracle) => ({
    git: git.length,
    ...effects,
    objects: objects.length,
    packs: packs.length,
    locks: locks.length,
    writes: writes.length,
    scratchObjects: scratchObjects.length,
    scratchPacks: scratchPacks.length,
  });
  const report = JSON.stringify({
    route,
    scenario,
    engine: { ...summary(engine), result: engine.result },
    oracle: { ...summary(oracle), result: oracle.result },
    fallback: fallbacks.map(summary),
  });
  t.diagnostic(report);
  if (process.env.CAP_EFFECT_REPORT) appendFileSync(process.env.CAP_EFFECT_REPORT, report + "\n");
  if (process.env.CAP_EFFECT_CALLS === "1")
    t.diagnostic(
      JSON.stringify({
        engine: engine.events,
        oracle: oracle.events,
        fallbacks: fallbacks.map((f) => f.events),
      }),
    );
  return { ...box, engine, oracle, fallbacks, hybrid, pythonVerdicts, hybridVerdicts };
}

function assertReachability(
  trace: ReturnType<typeof differential>,
  route: Route,
  scenario: Scenario,
) {
  const { oracle } = trace;
  assert.ok(oracle.counts.mergeTree > 0, oracle.result.stdout + oracle.result.stderr);
  if (route.endsWith("authors")) assert.ok(oracle.counts.remerge > 0, oracle.result.stdout);
  if (scenario === "driver" || scenario === "attributes differ")
    assert.ok(oracle.counts.driver > 0);
  if (scenario === "filter" || scenario === "renormalize") {
    assert.ok(oracle.counts.clean > 0);
    assert.ok(oracle.counts.smudge > 0);
  }
  if (scenario.startsWith("missing")) {
    assert.ok(oracle.counts.fetch > 0);
    assert.equal(
      oracle.packs.some((path) => path.endsWith(".pack")),
      scenario === "missing online",
    );
  }
}

function hybridBudget({ engine, oracle, fallbacks }: ReturnType<typeof differential>) {
  const [fallback] = fallbacks;
  assertEffectBudget(
    {
      driver: engine.counts.driver + (fallback?.counts.driver ?? 0),
      clean: engine.counts.clean + (fallback?.counts.clean ?? 0),
      smudge: engine.counts.smudge + (fallback?.counts.smudge ?? 0),
    },
    oracle.counts,
  );
}

function beforeReplay({
  engine,
  oracle,
  fallbacks,
  hybrid,
  hybridVerdicts,
  pythonVerdicts,
}: ReturnType<typeof differential>) {
  assert.deepEqual(engine.effects, [], "an external command ran before fallback");
  assert.equal(engine.counts.mergeTree + engine.counts.remerge + engine.counts.fetch, 0);
  assert.deepEqual(
    [
      ...engine.objects,
      ...engine.packs,
      ...engine.scratchObjects,
      ...engine.scratchPacks,
      ...engine.locks,
      ...engine.writes,
    ],
    [],
  );
  assert.equal(engine.result.status, "defer");
  assert.equal(fallbacks.length, 1);
  assert.deepEqual(hybrid, oracle.result);
  assert.deepEqual(hybridVerdicts, pythonVerdicts);
}

for (const route of routes) {
  const scenarios: readonly Scenario[] = route === "landing patch" ? cases : ["ordinary", "driver"];
  for (const scenario of scenarios) {
    void test(`${route}: ${scenario}`, async (t) => {
      const trace = differential(t, route, scenario);
      assertReachability(trace, route, scenario);
      if (scenario === "ordinary") {
        assert.deepEqual(trace.hybridVerdicts, trace.pythonVerdicts);
        if (route === "review patch" || route === "review authors")
          assert.equal(trace.hybridVerdicts.length, 1);
        assert.deepEqual(trace.engine.result, { status: "handled", ...trace.oracle.result });
        assert.equal(trace.fallbacks.length, 0);
        assertEffectBudget(trace.engine.counts, trace.oracle.counts);
        return;
      }
      await t.test(
        "hybrid driver and filter runs stay within the Python budget",
        { todo: true },
        () => hybridBudget(trace),
      );
      await t.test("effectful or unknown replay hands off before invocation", { todo: true }, () =>
        beforeReplay(trace),
      );
    });
  }
}

void test("an extra real driver execution trips the effect budget", (t) => {
  const box = prepare(t, "landing patch", "driver");
  function replay() {
    const result = spawnSync("git", ["merge-tree", "--write-tree", box.newBase, box.oldHead], {
      cwd: box.repo,
      env: box.env,
      timeout: 6000,
      encoding: "utf8",
    });
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr);
  }
  box.reset();
  const control = box.observe(replay);
  box.reset();
  const mutant = box.observe(() => {
    replay();
    replay();
  });
  assert.equal(control.counts.driver, 1);
  assert.equal(mutant.counts.mergeTree, control.counts.mergeTree + 1);
  assert.throws(
    () => assertEffectBudget(mutant.counts, control.counts),
    /driver: engine ran 2, Python ran 1/,
  );
});

const holder = `
import os, sqlite3, sys
path = sys.argv[1]
db = sqlite3.connect(path, isolation_level=None)
os.chmod(path, 0o600)
db.executescript("CREATE TABLE guard(id INTEGER PRIMARY KEY CHECK(id=1)); INSERT INTO guard VALUES(1); PRAGMA user_version=1")
db.execute("BEGIN IMMEDIATE")
print("held", flush=True)
sys.stdin.readline()
db.close()
`;

async function withWriter<T>(box: ReturnType<typeof prepare>, call: () => T): Promise<T> {
  const child = spawn("python3", ["-c", holder, box.ledger + ".reviews.lock.sqlite"], {
    cwd: box.repo,
    env: box.env,
    stdio: ["pipe", "pipe", "inherit"],
    timeout: 40000,
  });
  const closed = once(child, "close");
  try {
    const ready = await Promise.race([
      once(child.stdout, "data").then(([data]: unknown[]) => String(data)),
      closed.then(() => ""),
    ]);
    assert.equal(ready, "held\n");
    return call();
  } finally {
    child.stdin.end("\n");
    const [code] = await closed;
    assert.equal(code, 0);
  }
}

function assertOnlyHoldTelemetry({ ledger, seed }: ReturnType<typeof prepare>) {
  const text = readFileSync(ledger, "utf8");
  assert.ok(text.startsWith(seed), "writer contention changed existing evidence");
  for (const line of text.slice(seed.length).split("\n").filter(Boolean)) {
    const { event } = JSON.parse(line) as { event: string };
    assert.ok(event === "gate" || event === "friction", line);
  }
}

void test("landing recovery retries after SQLite writer contention", async (t) => {
  const box = prepare(t, "landing patch", "ordinary");
  box.reset();
  const pyBusy = await withWriter(box, () => box.observe(box.python));
  assert.match(pyBusy.result.stdout + pyBusy.result.stderr, /lock.*busy|lock.*wait/i);
  assertOnlyHoldTelemetry(box);
  const pyRetry = box.observe(box.python);
  box.reset();
  const tsBusy = await withWriter(box, () => box.observe(box.native));
  assert.equal(tsBusy.result.status, "handled", JSON.stringify(tsBusy.result));
  assert.match(tsBusy.result.stdout, /reviews lock busy/i);
  assertOnlyHoldTelemetry(box);
  const tsRetry = box.observe(box.native);
  assert.deepEqual(tsRetry.result, { status: "handled", ...pyRetry.result });
  assert.match(pyRetry.result.stdout, /dispatch the selected reviewer/);
  for (const [name, run] of Object.entries({ pyBusy, pyRetry, tsBusy, tsRetry })) {
    const { git, ...counts } = run.counts;
    t.diagnostic(
      JSON.stringify({
        name,
        git: git.length,
        ...counts,
        objects: run.objects.length,
        packs: run.packs.length,
        locks: run.locks.length,
        writes: run.writes.length,
      }),
    );
  }
});
