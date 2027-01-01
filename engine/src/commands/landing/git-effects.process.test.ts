import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { PROCESS_HANG_TIMEOUT_MS } from "../../../tooling/process-timeout.fixture.ts";
import { refIdentity } from "../ledger/attempt.ts";
import { runReviewRoundCommand } from "../review/review-round-cli.ts";
import { landCheckCmd } from "./entry-p9b.ts";
import {
  assertEffectBudget,
  capEffects,
  cases,
  findings,
  ref,
  withWriter,
  type Scenario,
} from "./git-effects-fixture.process.test.ts";
import {
  detectMergeCommitEffects,
  detectReplayEffects,
  effectsGit,
  type EffectKind,
  type GitEffectsReport,
} from "./git-effects.ts";

const orch = join(import.meta.dirname, "../../../../skills/agent-orchestration/scripts/orch.py");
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

const EXPECTED_KINDS: Readonly<Record<Scenario, readonly EffectKind[]>> = {
  ordinary: [],
  driver: ["merge-driver"],
  filter: ["filter", "renormalize"],
  renormalize: ["filter", "renormalize"],
  "attributes differ": ["attributes-differ", "merge-driver"],
  "missing online": ["partial-object"],
  "missing offline": ["partial-object"],
};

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
  function detect(): GitEffectsReport {
    const git = effectsGit({ cwd: repo, env: request.env });
    if (route.endsWith("authors"))
      return detectMergeCommitEffects(git, {
        commits: [newHead],
        includeDiffDrivers: false,
        env: request.env,
      });
    return detectReplayEffects(git, {
      mergeBase: fx.base,
      ours: newBase,
      theirs: oldHead,
      target: newHead,
      includeDiffDrivers: false,
      env: request.env,
    });
  }
  return {
    ...box,
    reset,
    ledger,
    seed,
    detect,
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
        timeout: PROCESS_HANG_TIMEOUT_MS,
      });
      assert.ifError(result.error);
      assert.ok(result.status !== null, result.stderr);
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

function summary(obs: {
  counts: {
    git: string[][];
    mergeTree: number;
    remerge: number;
    fetch: number;
    driver: number;
    clean: number;
    smudge: number;
  };
  objects: string[];
  packs: string[];
  locks: string[];
  writes: string[];
  scratchObjects: string[];
  scratchPacks: string[];
}) {
  const { git, ...effects } = obs.counts;
  return {
    git: git.length,
    ...effects,
    objects: obs.objects.length,
    packs: obs.packs.length,
    locks: obs.locks.length,
    writes: obs.writes.length,
    scratchObjects: obs.scratchObjects.length,
    scratchPacks: obs.scratchPacks.length,
  };
}

function compareCase(t: TestContext, route: Route, scenario: Scenario) {
  const box = prepare(t, route, scenario);
  // 1. Frozen Python oracle on identical copy.
  box.reset();
  const oracle = box.observe(box.python);
  const pythonVerdicts = appendedVerdicts(box);

  // 2. Unmodified base (existing native command + fallback if deferred) on identical copy.
  box.reset();
  const baseEngine = box.observe(box.native);
  const baseFallbacks = baseEngine.result.status === "defer" ? [box.observe(box.python)] : [];

  // 3. Candidate: pure pre-check gates invocation before replay; hands off once if not isolated.
  box.reset();
  const detected = box.observe(box.detect);
  const report = detected.result;
  const candidateNative = report.isolated ? box.observe(box.native) : undefined;
  const candidateFallbacks =
    !report.isolated || candidateNative?.result.status === "defer" ? [box.observe(box.python)] : [];
  const candidateResult = candidateFallbacks[0]?.result ?? candidateNative?.result;
  const candidateVerdicts = appendedVerdicts(box);

  const row = JSON.stringify({
    route,
    scenario,
    detected: { ...summary(detected), report },
    base: { engine: summary(baseEngine), fallback: baseFallbacks.map(summary) },
    candidate: {
      precheck: summary(detected),
      native: candidateNative ? summary(candidateNative) : null,
      fallback: candidateFallbacks.map(summary),
    },
    oracle: summary(oracle),
  });
  t.diagnostic(row);
  const reportPath = process.env.CAP_EFFECT_REPORT ?? "";
  if (reportPath !== "") appendFileSync(reportPath, row + "\n");
  return {
    box,
    oracle,
    pythonVerdicts,
    baseEngine,
    baseFallbacks,
    detected,
    report,
    candidateNative,
    candidateFallbacks,
    candidateResult,
    candidateVerdicts,
  };
}

function assertReachability(
  trace: ReturnType<typeof compareCase>,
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

function assertDetectionZeroEffects(detected: ReturnType<typeof compareCase>["detected"]) {
  assert.deepEqual(detected.effects, [], "pure detector ran an external driver/filter");
  assert.equal(detected.counts.mergeTree + detected.counts.remerge + detected.counts.fetch, 0);
  assert.deepEqual(
    [
      ...detected.objects,
      ...detected.packs,
      ...detected.scratchObjects,
      ...detected.scratchPacks,
      ...detected.locks,
      ...detected.writes,
    ],
    [],
    "pure detector mutated checkout, objects, packs, or locks",
  );
}

for (const route of routes) {
  const scenarios: readonly Scenario[] = route === "landing patch" ? cases : ["ordinary", "driver"];
  for (const scenario of scenarios) {
    void test(`${route}: ${scenario}`, async (t) => {
      const trace = compareCase(t, route, scenario);
      assertReachability(trace, route, scenario);
      assertDetectionZeroEffects(trace.detected);
      const expectedKinds = EXPECTED_KINDS[scenario];
      if (scenario === "ordinary") {
        assert.equal(trace.report.isolated, true, JSON.stringify(trace.report));
        assert.deepEqual(trace.report.kinds, []);
        assert.deepEqual(trace.candidateVerdicts, trace.pythonVerdicts);
        if (route === "review patch" || route === "review authors")
          assert.equal(trace.candidateVerdicts.length, 1);
        assert.deepEqual(trace.candidateNative?.result, {
          status: "handled",
          ...trace.oracle.result,
        });
        assert.equal(trace.candidateFallbacks.length, 0);
        assertEffectBudget(trace.candidateNative.counts, trace.oracle.counts);
        return;
      }
      await t.test("candidate driver and filter runs stay within the Python budget", () => {
        const [fallback] = trace.candidateFallbacks;
        assertEffectBudget(
          {
            driver:
              trace.detected.counts.driver +
              (trace.candidateNative?.counts.driver ?? 0) +
              (fallback?.counts.driver ?? 0),
            clean:
              trace.detected.counts.clean +
              (trace.candidateNative?.counts.clean ?? 0) +
              (fallback?.counts.clean ?? 0),
            smudge:
              trace.detected.counts.smudge +
              (trace.candidateNative?.counts.smudge ?? 0) +
              (fallback?.counts.smudge ?? 0),
          },
          trace.oracle.counts,
        );
        assert.ok(
          trace.detected.counts.fetch +
            (trace.candidateNative?.counts.fetch ?? 0) +
            (fallback?.counts.fetch ?? 0) <=
            trace.oracle.counts.fetch,
          "candidate exceeded Python fetch count",
        );
      });
      await t.test("effectful or partial input is detected before any replay", () => {
        assert.equal(trace.report.isolated, false, JSON.stringify(trace.report));
        for (const kind of expectedKinds)
          assert.ok(
            trace.report.kinds.includes(kind),
            `expected kind ${kind} in ${JSON.stringify(trace.report)}`,
          );
        assert.equal(trace.candidateNative, undefined, "native replay must not run");
        assert.equal(trace.candidateFallbacks.length, 1);
        assert.deepEqual(trace.candidateResult, trace.oracle.result);
        assert.deepEqual(trace.candidateVerdicts, trace.pythonVerdicts);
      });
    });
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
  const busy = pyBusy.result.stdout + pyBusy.result.stderr;
  assert.ok(busy.includes("lock stayed busy"), busy);
  assertOnlyHoldTelemetry(box);
  const pyRetry = box.observe(box.python);
  box.reset();
  const tsBusy = await withWriter(box, () => box.observe(box.native));
  assert.equal(tsBusy.result.status, "handled", JSON.stringify(tsBusy.result));
  assert.ok(tsBusy.result.stdout.includes("reviews lock busy"), tsBusy.result.stdout);
  assertOnlyHoldTelemetry(box);
  const tsRetry = box.observe(box.native);
  assert.deepEqual(tsRetry.result, { status: "handled", ...pyRetry.result });
  assert.ok(
    pyRetry.result.stdout.includes("dispatch the selected reviewer"),
    pyRetry.result.stdout,
  );
  // Pure detector still classifies the ordinary repo as isolated with zero effects.
  const precheck = box.observe(box.detect);
  assertDetectionZeroEffects(precheck);
  assert.equal(precheck.result.isolated, true);
});
