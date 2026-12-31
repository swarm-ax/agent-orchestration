import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { loadCatalog } from "../reviewer-selection/entry.ts";
import {
  classifyRubric,
  effortOptionKey,
  resolveLaunchHarness,
  resolveLaunchModel,
  t3SelectionOptions,
  type LaunchResolveResult,
} from "./launch-resolve.ts";
import { readLaunchSpec, type LaunchRubric, type ParsedLaunchSpec } from "./launch-spec.ts";
import { guarded, type DispatchEnv } from "./result.ts";

const root = new URL("../../../", import.meta.url).pathname;
const orchPy = join(root, "skills/agent-orchestration/scripts/orch.py");
const catalogFile = join(root, "skills/agent-orchestration/catalog.yaml");

const baseAssets = [
  "version: 1",
  "providers:",
  "  - id: codex",
  "    status: ok",
  "  - id: claudeAgent",
  "    status: ok",
  "  - id: antigravity",
  "    status: ok",
  "",
].join("\n");

const rubricStandard: LaunchRubric = {
  size: 1,
  uncertainty: 1,
  deps: 0,
  consequences: 0,
  verification: 1,
  coordination: 0,
};

function makeSandbox(assetsYaml = baseAssets) {
  const dir = mkdtempSync(join(tmpdir(), "ln2-resolve-"));
  const home = join(dir, "home");
  const cwd = join(dir, "work");
  mkdirSync(home, { recursive: true });
  mkdirSync(cwd, { recursive: true });
  const assetsPath = join(home, "assets.yaml");
  if (assetsYaml !== "") writeFileSync(assetsPath, assetsYaml);
  writeFileSync(join(cwd, "brief.txt"), "GOAL: test launch resolution\n");
  const env: DispatchEnv = {
    cwd,
    assetsPath,
    repoRoot: cwd,
    env: {
      HOME: home,
      AGENT_ORCHESTRATION_ASSETS: assetsPath,
      PATH: process.env.PATH,
      TZ: "UTC",
    },
  };
  return {
    dir,
    home,
    cwd,
    assetsPath,
    env,
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

function writeSpec(
  cwd: string,
  fields: Record<string, string>,
  rubric: LaunchRubric = rubricStandard,
): string {
  const specPath = join(cwd, "task.launch.yaml");
  const lines = [
    ...Object.entries(fields).map(([k, v]) => `${k}: ${v}`),
    `rubric: { size: ${rubric.size}, uncertainty: ${rubric.uncertainty}, deps: ${rubric.deps}, consequences: ${rubric.consequences}, verification: ${rubric.verification}, coordination: ${rubric.coordination} }`,
  ];
  writeFileSync(specPath, lines.join("\n") + "\n");
  return specPath;
}

function runPythonLaunch(
  env: DispatchEnv,
  specPath: string,
  extraArgs: string[],
): {
  status: number;
  stdout: string;
  stderr: string;
  payload: Record<string, unknown> | undefined;
} {
  const outPath = join(env.cwd, "out.payload.json");
  const res = spawnSync(
    "python3",
    [orchPy, "launch", specPath, "--no-probe", "--out", outPath, ...extraArgs],
    {
      cwd: env.cwd,
      encoding: "utf8",
      env: { ...process.env, ...env.env },
    },
  );
  let payload: Record<string, unknown> | undefined;
  try {
    payload = JSON.parse(readFileSync(outPath, "utf8")) as Record<string, unknown>;
  } catch {
    payload = undefined;
  }
  return {
    status: res.status ?? -1,
    stdout: res.stdout,
    stderr: res.stderr,
    payload,
  };
}

function callResolve(
  spec: ParsedLaunchSpec,
  env: DispatchEnv,
  opts: Partial<{
    cliAvailable: string;
    cliHarness: string;
    excludeProviders: string[];
    noProbe: boolean;
    briefOutput: boolean;
  }> = {},
): { status: "handled"; value: LaunchResolveResult } | { status: "defer"; reason: string } {
  try {
    const value = resolveLaunchModel({
      spec,
      env,
      noProbe: opts.noProbe ?? true,
      cliAvailable: opts.cliAvailable,
      cliHarness: opts.cliHarness,
      excludeProviders: opts.excludeProviders,
      briefOutput: opts.briefOutput,
    });
    return { status: "handled", value };
  } catch (error) {
    const checked = guarded(() => {
      throw error;
    });
    if (checked.status === "defer") return checked;
    throw error;
  }
}

void test("classifyRubric matches Python _classify_rubric across boundaries", () => {
  const cases: LaunchRubric[] = [
    { size: 0, uncertainty: 0, deps: 0, consequences: 0, verification: 0, coordination: 0 },
    { size: 1, uncertainty: 0, deps: 0, consequences: 1, verification: 0, coordination: 1 },
    { size: 1, uncertainty: 1, deps: 0, consequences: 2, verification: 1, coordination: 2 },
    { size: 1, uncertainty: 1, deps: 1, consequences: 0, verification: 1, coordination: 1 },
    { size: 2, uncertainty: 2, deps: 1, consequences: 2, verification: 1, coordination: 2 },
    { size: 2, uncertainty: 2, deps: 2, consequences: 2, verification: 2, coordination: 2 },
  ];
  const py = spawnSync(
    "python3",
    [
      "-c",
      [
        "import json, sys",
        `sys.path.insert(0, ${JSON.stringify(join(root, "skills/agent-orchestration/scripts"))})`,
        "import orch, orch_dispatch_orchestrator as m",
        "cases = json.loads(sys.argv[1])",
        "print(json.dumps([list(m._classify_rubric(orch, c, None)) for c in cases]))",
      ].join("; "),
      JSON.stringify(cases),
    ],
    { encoding: "utf8" },
  );
  assert.equal(py.status, 0, py.stderr);
  const expected = JSON.parse(py.stdout) as [string, string, string, number, string][];
  cases.forEach((rubric, i) => {
    const got = classifyRubric(rubric);
    assert.deepEqual(
      [got.complexity, got.risk, got.orchTier, got.total, got.rubricStr],
      expected[i],
    );
  });
});

void test("resolveLaunchHarness defaults to t3 and identifies codex", () => {
  assert.deepEqual(resolveLaunchHarness(undefined, ""), { harness: "t3", isCodex: false });
  assert.deepEqual(resolveLaunchHarness("t3", ""), { harness: "t3", isCodex: false });
  assert.deepEqual(resolveLaunchHarness("codex", ""), { harness: "codex", isCodex: true });
  assert.deepEqual(resolveLaunchHarness(undefined, "codex"), { harness: "codex", isCodex: true });
  assert.deepEqual(resolveLaunchHarness("t3", "codex"), { harness: "t3", isCodex: false });
});

void test("valid implementer resolution matches Python --available and --harness t3/codex", () => {
  const sb = makeSandbox();
  try {
    const specPath = writeSpec(sb.cwd, {
      role: "implementer",
      title: '"prune the orchard"',
      brief: "brief.txt",
      available: "[codex:gpt-6-2-sol]",
    });
    const catalog = loadCatalog(catalogFile, sb.assetsPath);
    const parsed = readLaunchSpec(specPath, sb.cwd, catalog);
    assert.ok(!("errors" in parsed));

    for (const harness of ["t3", "codex"] as const) {
      const cliAvail = "codex:gpt-6-2-sol,claudeAgent:claude-sonnet-5-5";
      const py = runPythonLaunch(sb.env, specPath, ["--harness", harness, "--available", cliAvail]);
      assert.equal(py.status, 0, `python failed for ${harness}: ${py.stderr}${py.stdout}`);
      assert.ok(py.payload, `missing payload for ${harness}`);

      const ts = callResolve(parsed, sb.env, { cliHarness: harness, cliAvailable: cliAvail });
      assert.equal(ts.status, "handled");
      assert.equal(ts.value.kind, "resolved");
      const ms = py.payload.modelSelection as {
        instanceId: string;
        model: string;
        options: { id: string; value: string }[];
      };
      assert.equal(ts.value.provider, ms.instanceId);
      assert.equal(ts.value.model, ms.model);
      assert.equal(ts.value.harness, harness);
      assert.equal(ts.value.isCodex, harness === "codex");
      if (harness === "t3") {
        assert.deepEqual(ts.value.selectionOptions, ms.options);
      } else {
        assert.equal(ts.value.effortKey, "model_reasoning_effort");
      }
      assert.ok(py.stdout.includes(ts.value.roleHeading));
      assert.ok(
        py.stdout.includes(`requested: ${ts.value.ref} (service_tier=${ts.value.serviceTier})`),
      );
      assert.ok(
        String(py.payload.message).includes(
          `model: ${ts.value.provider}/${ts.value.model} @ ${ts.value.effort}`,
        ),
      );
      assert.ok(
        String(py.payload.message).includes(
          `rubric: ${ts.value.rubricStr} (${ts.value.complexity}/${ts.value.risk})`,
        ),
      );
    }
  } finally {
    sb.cleanup();
  }
});

void test("valid reviewer and orchestrator resolution match Python", () => {
  const sb = makeSandbox();
  try {
    const catalog = loadCatalog(catalogFile, sb.assetsPath);
    const avail = "codex:gpt-6-2-sol,claudeAgent:claude-opus-5-5,antigravity:gemini-4-neon";

    const revSpecPath = writeSpec(sb.cwd, {
      role: "reviewer",
      title: '"review the patch"',
      brief: "brief.txt",
      implementer: "gpt-6-2-sol",
      available: `[${avail}]`,
      harness: "t3",
    });
    const revSpec = readLaunchSpec(revSpecPath, sb.cwd, catalog);
    assert.ok(!("errors" in revSpec));
    const pyRev = runPythonLaunch(sb.env, revSpecPath, ["--harness", "t3"]);
    assert.equal(pyRev.status, 0, pyRev.stderr + pyRev.stdout);
    const tsRev = callResolve(revSpec, sb.env, { cliHarness: "t3" });
    assert.equal(tsRev.status, "handled");
    assert.equal(tsRev.value.kind, "resolved");
    assert.ok(pyRev.payload);
    const revMs = pyRev.payload.modelSelection as {
      instanceId: string;
      model: string;
      options: { id: string; value: string }[];
    };
    assert.equal(tsRev.value.provider, revMs.instanceId);
    assert.equal(tsRev.value.model, revMs.model);
    assert.deepEqual(tsRev.value.selectionOptions, revMs.options);
    assert.equal(tsRev.value.reviewerStage, 1);

    const orchSpecPath = writeSpec(
      sb.cwd,
      {
        role: "orchestrator",
        title: '"coordinate wave"',
        brief: "brief.txt",
        available: `[${avail}]`,
        harness: "t3",
      },
      { size: 1, uncertainty: 1, deps: 1, consequences: 1, verification: 1, coordination: 1 },
    );
    const orchSpec = readLaunchSpec(orchSpecPath, sb.cwd, catalog);
    assert.ok(!("errors" in orchSpec));
    const pyOrch = runPythonLaunch(sb.env, orchSpecPath, ["--harness", "t3"]);
    assert.equal(pyOrch.status, 0, pyOrch.stderr + pyOrch.stdout);
    const tsOrch = callResolve(orchSpec, sb.env, { cliHarness: "t3" });
    assert.equal(tsOrch.status, "handled");
    assert.equal(tsOrch.value.kind, "resolved");
    assert.ok(pyOrch.payload);
    const orchMs = pyOrch.payload.modelSelection as {
      instanceId: string;
      model: string;
      options: { id: string; value: string }[];
    };
    assert.equal(tsOrch.value.provider, orchMs.instanceId);
    assert.equal(tsOrch.value.model, orchMs.model);
    assert.deepEqual(tsOrch.value.selectionOptions, orchMs.options);
    assert.equal(tsOrch.value.orchTier, "T2");
  } finally {
    sb.cleanup();
  }
});

void test("missing/incompatible model refusals match Python exit codes", () => {
  const sb = makeSandbox();
  try {
    const catalog = loadCatalog(catalogFile, sb.assetsPath);
    const specPath = writeSpec(
      sb.cwd,
      {
        role: "implementer",
        title: '"frontier task"',
        brief: "brief.txt",
        available: "[codex:gpt-6-luna]",
        harness: "t3",
      },
      { size: 2, uncertainty: 2, deps: 2, consequences: 2, verification: 2, coordination: 0 },
    );
    const spec = readLaunchSpec(specPath, sb.cwd, catalog);
    assert.ok(!("errors" in spec));

    // All providers excluded -> Python falls through to no-dispatchable-model (exit 3)
    const pyNoOffers = runPythonLaunch(sb.env, specPath, ["--exclude-provider", "codex"]);
    assert.equal(pyNoOffers.status, 3, pyNoOffers.stderr + pyNoOffers.stdout);
    const tsNoOffers = callResolve(spec, sb.env, { excludeProviders: ["codex"] });
    assert.equal(tsNoOffers.status, "handled");
    assert.equal(tsNoOffers.value.kind, "no-dispatchable-model");
    assert.equal(tsNoOffers.value.exitCode, 3);

    // Below-tier offer -> no-dispatchable-model (exit 3)
    const pyLow = runPythonLaunch(sb.env, specPath, []);
    assert.equal(pyLow.status, 3, pyLow.stderr + pyLow.stdout);
    const tsLow = callResolve(spec, sb.env, {});
    assert.equal(tsLow.status, "handled");
    assert.equal(tsLow.value.kind, "no-dispatchable-model");
    assert.equal(tsLow.value.exitCode, 3);
  } finally {
    sb.cleanup();
  }
});

void test("effortOptionKey and t3SelectionOptions handle known prefixes and custom effort_key", () => {
  const assets = new Map([
    [
      "providers",
      [
        new Map([["id", "codex"]]),
        new Map([["id", "claudeAgent"]]),
        new Map([["id", "antigravity"]]),
        new Map([
          ["id", "custom-pool"],
          ["effort_key", "thinkingBudget"],
        ]),
        new Map([["id", "unknown-pool"]]),
      ],
    ],
  ]);
  const sb = makeSandbox();
  try {
    const catalog = loadCatalog(catalogFile, sb.assetsPath);
    assert.equal(effortOptionKey(assets, "codex"), "reasoningEffort");
    assert.equal(effortOptionKey(assets, "claudeAgent"), "effort");
    assert.equal(effortOptionKey(assets, "antigravity"), "thought_level");
    assert.equal(effortOptionKey(assets, "custom-pool"), "thinkingBudget");
    assert.equal(effortOptionKey(assets, "unknown-pool"), undefined);
    assert.deepEqual(
      t3SelectionOptions(catalog, assets, "codex", "reasoningEffort", "high", "default"),
      [
        { id: "reasoningEffort", value: "high" },
        { id: "serviceTier", value: "default" },
      ],
    );
    assert.deepEqual(
      t3SelectionOptions(catalog, assets, "claudeAgent", "effort", "high", "default"),
      [
        { id: "effort", value: "high" },
        { id: "fastMode", value: false },
      ],
    );
  } finally {
    sb.cleanup();
  }
});

void test("unported spec options fail closed via defer", () => {
  const sb = makeSandbox();
  try {
    const catalog = loadCatalog(catalogFile, sb.assetsPath);

    const orchLadderPath = writeSpec(sb.cwd, {
      role: "orchestrator",
      title: '"explicit ladder"',
      brief: "brief.txt",
      ladder: '["codex:gpt-6-2-sol@medium"]',
      available: "[codex:gpt-6-2-sol]",
      harness: "t3",
    });
    const orchLadder = readLaunchSpec(orchLadderPath, sb.cwd, catalog);
    assert.ok(!("errors" in orchLadder));
    const gotLadder = callResolve(orchLadder, sb.env);
    assert.ok(gotLadder.status === "handled" && gotLadder.value.kind === "resolved");
    assert.deepEqual(gotLadder.value.sameRungs, ["codex/gpt-6-2-sol @ medium"]);
    assert.equal(gotLadder.value.maxEscalations, 2);

    const orchMaxEscPath = writeSpec(sb.cwd, {
      role: "orchestrator",
      title: '"max esc"',
      brief: "brief.txt",
      caps: "{ max_escalations: 1 }",
      available: "[codex:gpt-6-2-sol]",
      harness: "t3",
    });
    const orchMaxEsc = readLaunchSpec(orchMaxEscPath, sb.cwd, catalog);
    assert.ok(!("errors" in orchMaxEsc));
    const gotMaxEsc = callResolve(orchMaxEsc, sb.env);
    assert.ok(gotMaxEsc.status === "handled" && gotMaxEsc.value.kind === "resolved");
    const rungs = ["codex/gpt-6-2-sol @ low", "codex/gpt-6-2-sol @ medium"];
    assert.deepEqual(gotMaxEsc.value.sameRungs, rungs);
    assert.equal(gotMaxEsc.value.maxEscalations, 1);
    const pyMaxEsc = runPythonLaunch(sb.env, orchMaxEscPath, []);
    assert.ok(String(pyMaxEsc.payload?.message).includes(`ladder: ${rungs.join(" -> ")}\n`));

    const implPath = writeSpec(sb.cwd, {
      role: "implementer",
      title: '"active probe"',
      brief: "brief.txt",
      available: "[codex:gpt-6-2-sol]",
      harness: "t3",
    });
    const impl = readLaunchSpec(implPath, sb.cwd, catalog);
    assert.ok(!("errors" in impl));
    assert.equal(callResolve(impl, sb.env, { noProbe: false }).status, "defer");

    const noAssets = makeSandbox("");
    try {
      assert.equal(callResolve(impl, noAssets.env).status, "defer");
    } finally {
      noAssets.cleanup();
    }
  } finally {
    sb.cleanup();
  }
});

void test("r1 parity: claude fastMode, control-char offer, untrimmed harness, CLI-only available", () => {
  const sb = makeSandbox();
  try {
    const catalog = loadCatalog(catalogFile, sb.assetsPath);
    // 1. t3_tier_option from catalog emits fastMode: false for claudeAgent
    const claudeOpts = t3SelectionOptions(
      catalog,
      new Map(),
      "claudeAgent",
      "effort",
      "high",
      "default",
    );
    assert.deepEqual(claudeOpts, [
      { id: "effort", value: "high" },
      { id: "fastMode", value: false },
    ]);

    // 2. Spec without `available` passes when `--available` is provided on CLI
    const specNoAvail = writeSpec(sb.cwd, {
      role: "implementer",
      title: '"cli available only"',
      brief: "brief.txt",
      harness: "t3",
    });
    const parsedNoAvail = readLaunchSpec(
      specNoAvail,
      sb.cwd,
      catalog,
      "claudeAgent:claude-opus-5-5",
    );
    assert.ok(!("errors" in parsedNoAvail));
    const pyClaude = runPythonLaunch(sb.env, specNoAvail, [
      "--harness",
      "t3",
      "--available",
      "claudeAgent:claude-opus-5-5",
    ]);
    assert.equal(pyClaude.status, 0, pyClaude.stderr + pyClaude.stdout);
    const tsClaude = callResolve(parsedNoAvail, sb.env, {
      cliHarness: "t3",
      cliAvailable: "claudeAgent:claude-opus-5-5",
    });
    assert.equal(tsClaude.status, "handled");
    assert.equal(tsClaude.value.kind, "resolved");
    assert.ok(pyClaude.payload);
    assert.deepEqual(
      tsClaude.value.selectionOptions,
      (pyClaude.payload.modelSelection as { options: unknown[] }).options,
    );

    // 3. Control character in CLI offer is rejected before ranking (exit 1)
    const pyCtrl = runPythonLaunch(sb.env, specNoAvail, [
      "--harness",
      "t3",
      "--available",
      "codex:bad\x01id",
    ]);
    assert.equal(pyCtrl.status, 1);
    const tsCtrl = callResolve(parsedNoAvail, sb.env, {
      cliHarness: "t3",
      cliAvailable: "codex:bad\x01id",
    });
    assert.equal(tsCtrl.status, "handled");
    assert.equal(tsCtrl.value.kind, "malformed-offers");
    assert.equal(tsCtrl.value.exitCode, 1);

    // 4. Whitespace in `--harness` is preserved verbatim (not treated as codex)
    assert.deepEqual(resolveLaunchHarness(" codex ", ""), { harness: " codex ", isCodex: false });

    // 5. Valid non-ASCII Unicode offer succeeds (only control characters are rejected)
    const unicodeAvail = "codex:gpt-6-2-sol,extra:café";
    const pyUnicode = runPythonLaunch(sb.env, specNoAvail, [
      "--harness",
      "t3",
      "--available",
      unicodeAvail,
    ]);
    assert.equal(pyUnicode.status, 0, pyUnicode.stderr + pyUnicode.stdout);
    const tsUnicode = callResolve(parsedNoAvail, sb.env, {
      cliHarness: "t3",
      cliAvailable: unicodeAvail,
    });
    assert.equal(tsUnicode.status, "handled");
    assert.equal(tsUnicode.value.kind, "resolved");
    assert.equal(tsUnicode.value.provider, "codex");

    // 6. Invalid YAML `available: [123]` is ignored when valid `--available` is passed on CLI
    const specBadAvail = writeSpec(sb.cwd, {
      role: "implementer",
      title: '"cli overrides yaml available"',
      brief: "brief.txt",
      available: "[123]",
      harness: "t3",
    });
    const parsedOverride = readLaunchSpec(specBadAvail, sb.cwd, catalog, "codex:gpt-6-2-sol");
    assert.ok(!("errors" in parsedOverride));
    const pyOverride = runPythonLaunch(sb.env, specBadAvail, [
      "--harness",
      "t3",
      "--available",
      "codex:gpt-6-2-sol",
    ]);
    assert.equal(pyOverride.status, 0, pyOverride.stderr + pyOverride.stdout);
    const tsOverride = callResolve(parsedOverride, sb.env, {
      cliHarness: "t3",
      cliAvailable: "codex:gpt-6-2-sol",
    });
    assert.equal(tsOverride.status, "handled");
    assert.equal(tsOverride.value.kind, "resolved");
    assert.equal(tsOverride.value.provider, "codex");
  } finally {
    sb.cleanup();
  }
});
