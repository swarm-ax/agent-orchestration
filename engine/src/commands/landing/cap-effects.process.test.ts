import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";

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

const BINARY = process.env.AO_CAP_EFFECTS_BIN ?? "";

function runEngineCli(
  command: "review-round" | "land-check",
  args: string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
) {
  const result = spawnSync(BINARY, [command, ...args], {
    cwd,
    env: { ...env, AO_ENGINE: "ts", AO_ALLOW_PYTHON: "0" },
    encoding: "utf8",
    timeout: 35000,
  });
  assert.ifError(result.error);
  assert.ok(result.status !== null, result.stderr);
  const deferred =
    result.status !== 0 &&
    (result.stderr.includes("defer") ||
      result.stderr.includes("AO_ALLOW_PYTHON=0") ||
      result.stderr.includes("is not ported to the engine"));
  return deferred
    ? { status: "defer" as const, reason: result.stderr.trim() }
    : {
        status: "handled" as const,
        exitCode: result.status,
        stdout: result.stdout,
        stderr: result.stderr,
      };
}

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
  const isolatedEnv = {
    ...env,
    CODEX_HOME: join(run, "home", ".codex"),
    CLAUDE_CONFIG_DIR: join(run, "home", ".claude"),
    AO_REVIEWS_LOCK_TIMEOUT_MS: "250",
  };
  const request = { cwd: repo, env: isolatedEnv };
  function reset() {
    box.reset();
    mkdirSync(isolatedEnv.CODEX_HOME, { recursive: true });
    mkdirSync(isolatedEnv.CLAUDE_CONFIG_DIR, { recursive: true });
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
  const command = isReview ? "review-round" : "land-check";
  return {
    ...box,
    reset,
    ledger,
    seed,
    request,
    native: () => {
      if (BINARY !== "") return runEngineCli(command, args, repo, isolatedEnv);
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
      const result = spawnSync("python3", [orch, command, ...args], {
        cwd: repo,
        env: { ...isolatedEnv, AO_ENGINE: "python", _AO_HANDED_OFF: "1" },
        encoding: "utf8",
        timeout: 35000,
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
  const row = JSON.stringify({
    route,
    scenario,
    mode: BINARY === "" ? "node" : "binary",
    engine: { ...summary(engine), status: engine.result.status },
    fallback: fallbacks.map(summary),
    oracle: summary(oracle),
  });
  t.diagnostic(row);
  const reportPath = process.env.CAP_EFFECT_REPORT ?? "";
  if (reportPath !== "") appendFileSync(reportPath, row + "\n");
  return { box, oracle, engine, fallbacks, hybrid, pythonVerdicts, hybridVerdicts };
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

function assertZeroReplayEffects(engine: ReturnType<typeof differential>["engine"]) {
  assert.deepEqual(engine.effects, [], "an external command ran before fallback");
  assert.equal(
    engine.counts.mergeTree + engine.counts.remerge + engine.counts.fetch,
    0,
    `expected 0 merge-tree/remerge/fetch before fallback, got ${JSON.stringify(engine.counts)}`,
  );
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
    "engine mutated repo objects, packs, locks, or files before fallback",
  );
}

for (const route of routes) {
  const scenarios: readonly Scenario[] = route === "landing patch" ? cases : ["ordinary", "driver"];
  for (const scenario of scenarios) {
    void test(`${route}: ${scenario}`, (t) => {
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
      assertZeroReplayEffects(trace.engine);
      assert.equal(trace.engine.result.status, "defer");
      assert.equal(trace.fallbacks.length, 1);
      const [fallback] = trace.fallbacks;
      assertEffectBudget(
        {
          driver: trace.engine.counts.driver + (fallback?.counts.driver ?? 0),
          clean: trace.engine.counts.clean + (fallback?.counts.clean ?? 0),
          smudge: trace.engine.counts.smudge + (fallback?.counts.smudge ?? 0),
        },
        trace.oracle.counts,
      );
      assert.ok(
        trace.engine.counts.fetch + (fallback?.counts.fetch ?? 0) <= trace.oracle.counts.fetch,
        "hybrid exceeded Python fetch count",
      );
      assert.deepEqual(trace.hybrid, trace.oracle.result);
      assert.deepEqual(trace.hybridVerdicts, trace.pythonVerdicts);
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
  for (const scenario of ["ordinary", "driver"] as const) {
    const box = prepare(t, "landing patch", scenario);
    box.reset();
    const pyBusy = await withWriter(box, () => box.observe(box.python));
    const busy = pyBusy.result.stdout + pyBusy.result.stderr;
    assert.ok(busy.includes("lock stayed busy"), busy);
    assertOnlyHoldTelemetry(box);
    const pyRetry = box.observe(box.python);
    box.reset();
    const tsBusy = await withWriter(box, () => box.observe(box.native));
    if (scenario === "driver") {
      assertZeroReplayEffects(tsBusy);
      assert.equal(tsBusy.result.status, "defer");
      continue;
    }
    assert.equal(tsBusy.result.status, "handled", JSON.stringify(tsBusy.result));
    assert.ok(tsBusy.result.stdout.includes("reviews lock busy"), tsBusy.result.stdout);
    assertOnlyHoldTelemetry(box);
    const tsRetry = box.observe(box.native);
    assert.deepEqual(tsRetry.result, { status: "handled", ...pyRetry.result });
    assert.ok(
      pyRetry.result.stdout.includes("dispatch the selected reviewer"),
      pyRetry.result.stdout,
    );
  }
});

void test("negative control: unused merge driver and unrelated attribute stay native", (t) => {
  const box = prepare(t, "landing patch", "ordinary");
  box.reset();
  const marker = join(box.run, "unused-driver.log");
  const script = join(box.run, "unused-driver.sh");
  writeFileSync(
    script,
    `#!/bin/sh\necho hit >> '${marker}'\nexec git merge-file --union "$1" "$2" "$3"\n`,
    {
      mode: 0o755,
    },
  );
  execFileSync("git", ["-C", box.repo, "config", "merge.unused.driver", `'${script}' %A %O %B`], {
    env: box.request.env,
  });
  // Unrelated attribute difference (linguist-generated) on README.md.
  writeFileSync(join(box.repo, ".gitattributes"), "README.md linguist-generated=true\n");
  execFileSync("git", ["-C", box.repo, "add", ".gitattributes"], { env: box.request.env });
  execFileSync(
    "git",
    [
      "-C",
      box.repo,
      "-c",
      "user.name=T",
      "-c",
      "user.email=t@example.invalid",
      "commit",
      "-qm",
      "attr",
    ],
    { env: box.request.env },
  );
  const oracle = box.observe(box.python);
  const engine = box.observe(box.native);
  assert.equal(existsSync(marker), false, "unused merge driver ran");
  assert.deepEqual(engine.result, { status: "handled", ...oracle.result });
  assertEffectBudget(engine.counts, oracle.counts);
});

void test("landing patch: lfs filter/pointer defers with zero executions (FP-MAIN-5)", (t) => {
  const box = prepare(t, "landing patch", "filter");
  const lfsLog = join(box.run, "lfs.log");
  const lfsBin = join(box.run, "fake-lfs.sh");
  const configureLfs = () => {
    box.reset();
    writeFileSync(lfsBin, `#!/bin/sh\nprintf '%s\\n' "$1" >> '${lfsLog}'\nexec cat\n`, {
      mode: 0o755,
    });
    const g = (...args: string[]) =>
      execFileSync("git", ["-C", box.repo, ...args], {
        env: box.request.env,
        encoding: "utf8",
      }).trim();
    g("config", "--remove-section", "filter.fixture");
    g("config", "filter.lfs.clean", `'${lfsBin}' clean`);
    g("config", "filter.lfs.smudge", `'${lfsBin}' smudge`);
    g("config", "filter.lfs.process", `'${lfsBin}' filter-process`);
    g("config", "filter.lfs.required", "true");
    g("config", "merge.renormalize", "true");
    writeFileSync(
      join(box.repo, ".git", "info", "attributes"),
      "README.md filter=lfs diff=lfs merge=lfs -text\n",
    );
  };
  const countLfs = () =>
    existsSync(lfsLog) ? readFileSync(lfsLog, "utf8").split("\n").filter(Boolean).length : 0;

  // 1. Python oracle alone (must actually execute the LFS filter)
  configureLfs();
  const oracle = box.observe(box.python);
  const pyLfs = countLfs();
  assert.ok(pyLfs > 0, `expected Python oracle to invoke LFS filter, got ${pyLfs}`);

  // 2. Native engine (must defer BEFORE running LFS filter/driver)
  configureLfs();
  const engine = box.observe(box.native);
  const engineLfs = countLfs();
  assert.equal(engineLfs, 0, `LFS executed ${engineLfs} times before deferring`);
  assertZeroReplayEffects(engine);
  const fallbacks = engine.result.status === "defer" ? [box.observe(box.python)] : [];
  const totalLfs = countLfs();
  t.diagnostic(
    JSON.stringify({
      route: "landing patch",
      scenario: "lfs",
      mode: BINARY === "" ? "node" : "binary",
      engineLfs,
      totalLfs,
      pyLfs,
      engineStatus: engine.result.status,
      engineGit: engine.counts.git.length,
      fallbackGit: fallbacks[0]?.counts.git.length ?? 0,
      oracleGit: oracle.counts.git.length,
    }),
  );
  assert.equal(engine.result.status, "defer");
  assert.equal(fallbacks.length, 1);
  assert.deepEqual(fallbacks[0]?.result, oracle.result);
  assert.ok(totalLfs <= pyLfs, `total LFS ${totalLfs} exceeded Python ${pyLfs}`);
});

function makePromisor(box: ReturnType<typeof prepare>, remoteName: string, oid: string) {
  const remote = join(box.run, remoteName);
  const g = (...args: string[]) =>
    execFileSync("git", ["-C", box.repo, ...args], {
      env: box.request.env,
      encoding: "utf8",
    }).trim();
  execFileSync("git", ["clone", "-q", "--bare", "--no-hardlinks", box.repo, remote], {
    env: box.request.env,
  });
  for (const key of ["uploadpack.allowFilter", "uploadpack.allowAnySHA1InWant"])
    execFileSync("git", ["-C", remote, "config", key, "true"], { env: box.request.env });
  for (const [k, v] of [
    ["core.repositoryformatversion", "1"],
    ["extensions.partialClone", "lazy"],
    ["remote.lazy.url", "file://" + remote],
    ["remote.lazy.promisor", "true"],
    ["remote.lazy.partialclonefilter", "blob:none"],
    ["protocol.file.allow", "always"],
  ] as const)
    g("config", k, v);
  const obj = join(box.repo, ".git", "objects", oid.slice(0, 2), oid.slice(2));
  renameSync(obj, obj + ".removed");
  return { g, obj };
}

function stageMissingAttr(box: ReturnType<typeof prepare>, remoteName: string) {
  const attrPath = join(box.repo, ".gitattributes");
  writeFileSync(attrPath, "README.md merge=custom\n");
  const g = (...args: string[]) =>
    execFileSync("git", ["-C", box.repo, ...args], {
      env: box.request.env,
      encoding: "utf8",
    }).trim();
  g("add", ".gitattributes");
  const oid = g("rev-parse", ":.gitattributes");
  unlinkSync(attrPath);
  g("-c", "user.name=T", "-c", "user.email=t@example.invalid", "commit", "-qm", "tmp-attr");
  const res = makePromisor(box, remoteName, oid);
  g("reset", "-q", "--soft", "HEAD~1");
  return res;
}

void test("promisor repo with index-only missing .gitattributes defers with zero fetches", (t) => {
  const box = prepare(t, "landing patch", "ordinary");
  box.reset();
  const { obj } = stageMissingAttr(box, "attr-lazy.git");
  assert.equal(existsSync(obj), false);
  const engine = box.observe(box.native);
  assertZeroReplayEffects(engine);
  assert.equal(engine.result.status, "defer");
  assert.equal(existsSync(obj), false, "missing index-only .gitattributes was fetched");
});

void test("F1: missing commit on reachable promisor with driver defers with zero fetch/pack/driver", (t) => {
  const box = prepare(t, "landing patch", "driver");
  box.reset();
  const { obj } = makePromisor(box, "commit-lazy.git", box.oldHead);
  const engine = box.observe(box.native);
  assertZeroReplayEffects(engine);
  assert.equal(engine.result.status, "defer");
  assert.equal(existsSync(obj), false, "missing commit was fetched before defer");
});

void test("F1: core.fsmonitor marker never executes during probe or index attribute check", (t) => {
  const box = prepare(t, "landing patch", "ordinary");
  box.reset();
  const marker = join(box.run, "fsmonitor.log");
  const fsmon = join(box.run, "fsmon.sh");
  writeFileSync(fsmon, `#!/bin/sh\necho hit >> '${marker}'\nexit 1\n`, { mode: 0o755 });
  const { g } = stageMissingAttr(box, "attr-fsmon.git");
  g("config", "core.fsmonitor", fsmon);
  const engine = box.observe(box.native);
  assertZeroReplayEffects(engine);
  assert.equal(engine.result.status, "defer");
  assert.equal(existsSync(marker), false, "core.fsmonitor ran before defer");
});

void test("F1: landing cycle defers with zero effects when git lacks --no-lazy-fetch", (t) => {
  const box = prepare(t, "landing cycle", "driver");
  box.reset();
  const { g, obj } = makePromisor(box, "cycle-oldgit.git", box.oldHead);
  const marker = join(box.run, "fsmonitor.log");
  const fsmon = join(box.run, "fsmon.sh");
  writeFileSync(fsmon, `#!/bin/sh\necho hit >> '${marker}'\nexit 1\n`, { mode: 0o755 });
  g("config", "core.fsmonitor", fsmon);
  const oldBin = join(box.run, "old-git-bin");
  mkdirSync(oldBin, { recursive: true });
  const savedPath = box.request.env.PATH;
  const prevGit = join(savedPath.split(":")[0] ?? "", "git");
  const rc129Log = join(dirname(box.run), "rc129.log");
  writeFileSync(
    join(oldBin, "git"),
    `#!/bin/sh\ncase " $* " in *" --no-lazy-fetch "*) echo hit >> '${rc129Log}'; echo "error: unknown option \\\`no-lazy-fetch'" >&2; exit 129;; esac\nexec '${prevGit}' "$@"\n`,
    { mode: 0o755 },
  );
  box.request.env.PATH = `${oldBin}:${savedPath}`;
  try {
    const engine = box.observe(box.native);
    assertZeroReplayEffects(engine);
    assert.equal(engine.result.status, "defer");
    assert.equal(
      existsSync(rc129Log),
      true,
      "expected git --no-lazy-fetch rc=129 path to be exercised",
    );
    assert.equal(existsSync(obj), false, "missing commit was fetched on rc=129 fallback");
    assert.equal(existsSync(marker), false, "core.fsmonitor ran on rc=129 fallback");
  } finally {
    box.request.env.PATH = savedPath;
    if (existsSync(rc129Log)) unlinkSync(rc129Log);
  }
});
