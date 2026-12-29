// Wires `launch-spec`, `launch-resolve`, and `launch-payload` for `orch launch` (LN-4/LN-5, #618).
// Handles implementer, reviewer, and orchestrator dispatches whose assets require no live probe.
import { existsSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";

import {
  loadAssets,
  loadPolicy,
  preference,
  type PolicyFile,
  type YamlMap,
} from "../core/entry.ts";
import * as briefs from "./launch-compiled.ts";
import {
  buildCodexPayload,
  checkExplicitOutput,
  executionError,
  finishLaunchLocks,
  finishStaticProbe,
  isLangTag,
  launchGateLedger,
  outputTarget,
  refuseExecution,
  type OutputTarget,
} from "./launch-execution.ts";
import {
  cleanupStaleLaunchPayloads,
  cleanupLaunchPayload,
  formatLaunchOutput,
  renderLaunchPayload,
  safeRealPath,
  t3WorkspaceStrategy,
  writeLaunchPayloadFile,
  type LaunchPayload,
} from "./launch-payload.ts";
import { resolveLaunchHarness, resolveLaunchModel } from "./launch-resolve.ts";
import * as roles from "./launch-roles.ts";
import { readCatalogSpec, type ParsedLaunchSpec } from "./launch-spec.ts";
import { deferNow, handled, type DispatchEnv, type DispatchResult } from "./result.ts";

type ResolvedOffer = Extract<ReturnType<typeof resolveLaunchModel>, { kind: "resolved" }>;
const SELF_REVIEW = new Set(["none", "cheap", "full"]);

function trimEdge(s: string, match: (c: string) => boolean): string {
  let a = 0;
  let b = s.length;
  while (a < b && match(s[a] ?? "")) a++;
  while (b > a && match(s[b - 1] ?? "")) b--;
  return s.slice(a, b);
}

function slugOf(title: string): string {
  let out = "";
  for (const ch of title.toLowerCase()) {
    const ok = (ch >= "a" && ch <= "z") || (ch >= "0" && ch <= "9");
    out += ok ? ch : out.length > 0 && !out.endsWith("-") ? "-" : "";
  }
  const dash = (c: string) => c === "-";
  return trimEdge(trimEdge(out, dash).slice(0, 48), dash) || "task";
}

const utcStamp = (now: Date): string =>
  now.toISOString().slice(0, 16).replaceAll("-", "").replace("T", "").replace(":", "");
const isDir = (p: string): boolean => {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
};

function isStaticProvider(item: unknown): boolean {
  if (!(item instanceof Map)) return false;
  const status: unknown = item.get("status");
  if (item.has("probe") || (status !== undefined && status !== "ok")) return false;
  const groups: unknown = item.get("groups");
  return (
    !Array.isArray(groups) ||
    groups.every(
      (g) => g instanceof Map && (g.get("status") === undefined || g.get("status") === "ok"),
    )
  );
}

function canSkipProbe(assetsPath: string, env: DispatchEnv): YamlMap | undefined {
  const codexHome = env.env?.CODEX_HOME;
  const home = env.env?.HOME ?? process.env.HOME;
  const hasCodex =
    (codexHome !== undefined && codexHome !== "" && isDir(codexHome)) ||
    (home !== undefined && home !== "" && isDir(join(home, ".codex")));
  if (!existsSync(assetsPath) || hasCodex) return undefined;
  const loaded = loadAssets(assetsPath, (file) =>
    existsSync(file) ? readFileSync(file) : undefined,
  );
  if (!loaded.ok) return undefined;
  const approvals = loaded.assets.get("approvals");
  const providers = loaded.assets.get("providers");
  if (Array.isArray(approvals) && approvals.length > 0) return undefined;
  if (Array.isArray(providers) && !providers.every(isStaticProvider)) return undefined;
  return loaded.assets;
}

function buildHeader(
  spec: ParsedLaunchSpec,
  ref: string,
  r: ResolvedOffer,
  degLine: string | undefined,
  workerFindings: number,
): string[] {
  const lines = [
    `${spec.role.toUpperCase()} \u2014 repeat this block, updated, at every phase boundary`,
    ...(spec.role === "orchestrator"
      ? roles.orchestratorHeaderLines(ref, r, workerFindings)
      : [`model: ${ref}`, ...(degLine !== undefined ? [degLine] : [])]),
  ];
  const caps = spec.caps;
  const capParts = [
    ...(caps.maxChildrenPerPool !== undefined
      ? [`children per pool ${caps.maxChildrenPerPool}`]
      : []),
    ...(caps.budget !== undefined
      ? [
          `budget ${Object.keys(caps.budget)
            .map((k) => `${k} ${caps.budget?.[k]}`)
            .join(", ")}`,
        ]
      : []),
  ];
  if (capParts.length > 0) lines.push(`caps: ${capParts.join("; ")}`);
  if (spec.workspace.present) {
    const ws = spec.workspace;
    const txt =
      ws.strategy === "worktree"
        ? `worktree from ${ws.base}`
        : ws.strategy === "existing_worktree"
          ? `existing_worktree at ${ws.worktreePath}`
          : "root";
    lines.push(
      `workspace: ${txt}${ws.children !== undefined && ws.children !== "" ? `; children ${ws.children}` : ""}`,
    );
  }
  return [
    ...lines,
    "SERVICE_TIER: default; native subagents inherit this tier",
    `rubric: ${r.rubricStr} (${r.complexity}/${r.risk})`,
    "verify: use dispatch-check after dispatch (references/harnesses.md#verify-dispatch)",
  ];
}

function readSpecOrFail(
  specPath: string,
  catalogPath: string,
  cliAvailable: string | undefined,
  cliHarness: string | undefined,
  env: DispatchEnv,
  explicit: OutputTarget | undefined,
): ParsedLaunchSpec | DispatchResult {
  const spec = readCatalogSpec(specPath, env.cwd, catalogPath, env.assetsPath, cliAvailable);
  if (!("errors" in spec)) return spec;
  const shown = spec.errors.map((e) => `error: ${e}`);
  if (shown.length > 10)
    shown.splice(10, Infinity, `\u2026 ${shown.length - 10} more (rerun with --full)`);
  const cleaned =
    explicit === undefined
      ? cleanupStaleLaunchPayloads(resolve(env.cwd, specPath), cliHarness)
      : cleanupLaunchPayload(explicit.path, explicit.display);
  return handled(1, [
    ...(explicit === undefined ? shown : cleaned),
    ...(explicit === undefined ? cleaned : shown),
    `error: ${spec.errors.length} problem(s); action: fix ${specPath} and rerun launch`,
  ]);
}

type BuiltLaunch = {
  payload: LaunchPayload;
  compiled: briefs.Compiled | undefined;
  phaseRef: string | undefined;
  repoBase: string;
};

function buildPayload(
  input: briefs.LaunchInput,
  planPath: string | undefined,
  target: OutputTarget,
): BuiltLaunch | DispatchResult {
  const { spec, r, assets, fields: policyFields, slug, repoDir, env, options } = input;
  const rawSelf =
    policyFields.get("Worker-self-review") ?? preference(assets, "worker_self_review");
  const selfReview = typeof rawSelf === "string" && SELF_REVIEW.has(rawSelf) ? rawSelf : "cheap";
  const prefLang = preference(assets, "owner_language");
  const lang = isLangTag(prefLang)
    ? prefLang
    : (policyFields.get("Owner-language") ?? options.language ?? "the owner's message language");
  const now = options.clock !== undefined ? new Date(options.clock.ms) : new Date();
  const clientRequestId = `launch-${slug}-${r.provider}-${r.model}-${r.effort}-${utcStamp(now)}`;
  const rawBase = basename(trimEdge(repoDir, (c) => c === "/" || c === "\\")) || "unknown";
  const repoBase = briefs.launchRepoBase(rawBase, spec, assets, policyFields, repoDir, env);
  const phaseRef = roles.computePhaseRef(spec, options.ref, clientRequestId);
  const rawFindings: unknown = preference(assets, "escalation.findings");
  const findings =
    typeof rawFindings === "number" && Number.isInteger(rawFindings) && rawFindings >= 1
      ? rawFindings
      : 3;
  const base = buildHeader(spec, r.displayRef, r, roles.reviewerDegradation(r).degLine, findings);
  const header = roles.finalizeHeader(
    base,
    spec,
    planPath,
    selfReview,
    lang,
    phaseRef,
    repoBase,
    env,
  );
  const compiled = spec.compiled
    ? briefs.compileLaunch({ ...input, phaseRef }, header, selfReview, now)
    : undefined;
  if (compiled && "status" in compiled) return compiled;
  const message = compiled?.message ?? `${header.join("\n")}\n\n${spec.briefText}`;
  const payload: LaunchPayload = {
    title: spec.title,
    message,
    modelSelection: { instanceId: r.provider, model: r.model, options: r.selectionOptions },
    workspaceStrategy: t3WorkspaceStrategy(spec.workspace),
    clientRequestId,
  };
  const ready = r.isCodex
    ? buildCodexPayload(payload, r, spec.workspace, repoDir, env, options.profile)
    : payload;
  if (typeof ready === "string") {
    finishStaticProbe(env);
    return refuseExecution(target, ready);
  }
  return { payload: ready, compiled, phaseRef, repoBase };
}

function finishDispatch(
  specAbs: string,
  spec: ParsedLaunchSpec,
  r: ResolvedOffer,
  built: BuiltLaunch,
  target: OutputTarget,
  slug: string,
  env: DispatchEnv,
  options: briefs.BriefOptions,
): DispatchResult {
  const { payload, compiled, phaseRef, repoBase } = built;
  const { path: outPath, display } = target;
  const gate = launchGateLedger(specAbs, env, options.ledger);
  if (gate?.needsRotation === true) deferNow("ledger needs rotation");
  if (gate !== undefined && safeRealPath(gate.realLedger) === safeRealPath(outPath))
    deferNow("ledger path matches payload path");
  const writePayload = (): void => {
    writeLaunchPayloadFile(
      outPath,
      renderLaunchPayload(payload, r.harness !== "t3" && r.harness !== "codex"),
    );
  };
  let report: DispatchResult | undefined;
  if (compiled !== undefined) {
    report = compiled.record(outPath, writePayload);
  } else {
    try {
      writePayload();
    } catch (e) {
      return handled(1, [
        `error: cannot write payload to ${outPath}: ${e instanceof Error ? e.message : String(e)}`,
        "error: 1 problem(s); action: pass a writable file path to --out and rerun launch",
      ]);
    }
  }
  if (report && report.status === "handled" && report.exitCode !== 0) return report;
  finishLaunchLocks(specAbs, env, options.ledger, options.clock?.stamp);
  if (report) return report;
  const deg = roles.reviewerDegradation(r);
  const out = formatLaunchOutput({
    role: spec.role,
    roleHeading: r.roleHeading,
    provider: r.provider,
    modelId: r.model,
    effort: r.effort,
    serviceTier: r.serviceTier,
    complexity: r.complexity,
    risk: r.risk,
    rubricStr: r.rubricStr,
    ref: phaseRef ?? slug,
    repoBase,
    outPath: display,
    harness: r.harness,
    isCodex: r.isCodex,
    sameRungs: r.sameRungs,
    switchRung: r.switchRung ?? null,
    phaseRef: phaseRef ?? null,
    assetsPath: env.assetsPath,
    defaultAssetsPath: roles.defaultAssetsPath(env),
    reviewerLines: deg.lines,
    reviewerActionSuffix: deg.actionSuffix,
    preNotes: r.preNotes,
    notes: r.notes,
  });
  return handled(0, out.stdout, out.stderr);
}

function requireSupportedSpec(spec: ParsedLaunchSpec, options: briefs.BriefOptions): void {
  if (!spec.compiled && options.ref !== undefined) deferNow("manual launch with ref");
  if (spec.repo?.startsWith("~") === true) deferNow("tilde repo path");
}

function prepareLaunch(
  specPath: string,
  catalogPath: string,
  cliAvailable: string | undefined,
  cliHarness: string | undefined,
  env: DispatchEnv,
  options: briefs.BriefOptions,
): { spec: ParsedLaunchSpec; specAbs: string; target: OutputTarget } | DispatchResult {
  if (specPath.includes("\0")) deferNow("path needs Python");
  const specAbs = resolve(env.cwd, specPath);
  const explicit =
    options.out === undefined ? undefined : outputTarget(specAbs, "", env.cwd, options.out);
  if (explicit !== undefined) checkExplicitOutput(explicit, env, options.ledger);
  const spec = readSpecOrFail(specPath, catalogPath, cliAvailable, cliHarness, env, explicit);
  if ("status" in spec) return spec;
  const { harness, isCodex } = resolveLaunchHarness(cliHarness, spec.harness);
  const target = explicit ?? outputTarget(specAbs, harness, env.cwd);
  const execution = executionError(isCodex, options.profile, options.language);
  if (execution !== undefined) return refuseExecution(target, execution);
  if (spec.compiled && explicit !== undefined) deferNow("compiled launch with explicit output");
  if (spec.compiled) briefs.requireBriefPaths(options);
  return { spec, specAbs, target };
}

export function dispatchLaunch(
  specPath: string,
  catalogPath: string,
  cliAvailable: string | undefined,
  cliHarness: string | undefined,
  env: DispatchEnv,
  options: briefs.BriefOptions = { paths: [] },
): DispatchResult {
  const ready = prepareLaunch(specPath, catalogPath, cliAvailable, cliHarness, env, options);
  if ("status" in ready) return ready;
  const { spec, specAbs, target } = ready;
  const slug = slugOf(spec.title);
  const planPath = spec.plan !== undefined ? roles.resolvePlanPath(specAbs, spec.plan) : undefined;
  roles.checkLaunchPause(planPath, env, options.ref ?? slug);
  if (planPath !== undefined) {
    if (options.out !== undefined) deferNow("managed launch with explicit output");
    const failed = roles.checkManagedPlan(
      planPath,
      spec.multiItem,
      specAbs,
      cliHarness,
      spec.harness,
      env,
    );
    if (failed !== undefined) return failed;
  }
  requireSupportedSpec(spec, options);
  const assets = canSkipProbe(env.assetsPath, env);
  if (assets === undefined) deferNow("probe runs before launch resolution");
  const repoDir = spec.repo !== undefined ? resolve(dirname(specAbs), spec.repo) : env.cwd;
  const policy = spec.compiled
    ? briefs.selectedPolicy(repoDir, env)
    : loadPolicy(repoDir, (f: PolicyFile): Uint8Array | undefined =>
        existsSync(join(repoDir, f)) ? readFileSync(join(repoDir, f)) : undefined,
      );
  if (policy.found && policy.errors.length > 0) deferNow("repository policy needs Python");
  const excludeProviders = briefs.reviewExclusions(spec, policy.fields, options.paths);
  const r = resolveLaunchModel({
    spec,
    env,
    cliAvailable,
    cliHarness,
    excludeProviders,
    noProbe: true,
    briefOutput: false,
    clock: options.clock,
    ledger: options.ledger,
  });
  if (r.kind !== "resolved") {
    if (options.out !== undefined)
      deferNow("explicit output cleanup after model selection needs Python");
    return roles.formatResolveFailure(r, specAbs, cliHarness, spec.harness);
  }
  const { fields } = policy;
  const built = buildPayload(
    { spec, r, assets, fields, slug, repoDir, env, options, specAbs },
    planPath,
    target,
  );
  if ("status" in built) return built;
  return finishDispatch(specAbs, spec, r, built, target, slug, env, options);
}
