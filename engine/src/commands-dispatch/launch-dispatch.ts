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
import { finishLaunchLocks } from "./launch-gate.ts";
import {
  cleanupStaleLaunchPayloads,
  defaultPayloadPath,
  formatCodexCommand,
  formatLaunchOutput,
  renderLaunchPayload,
  t3WorkspaceStrategy,
  writeLaunchPayloadFile,
  type LaunchPayload,
} from "./launch-payload.ts";
import { resolveLaunchHarness, resolveLaunchModel } from "./launch-resolve.ts";
import {
  checkManagedPlan,
  checkPlanPause,
  computePhaseRef,
  defaultAssetsPath,
  escalationFindings,
  launchRepoBase,
  multiItemPlanLines,
  orchestratorCloseLines,
  orchestratorHeaderLines,
  planHandoffLine,
  resolvePlanPath,
  reviewerDegradation,
} from "./launch-roles.ts";
import { readCatalogSpec, type LaunchWorkspace, type ParsedLaunchSpec } from "./launch-spec.ts";
import { requireNoPause } from "./pause-check.ts";
import { action, deferNow, handled, type DispatchEnv, type DispatchResult } from "./result.ts";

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

function isLangTag(v: unknown): v is string {
  if (typeof v !== "string" || v === "") return false;
  const [head = "", ...rest] = v.split("-");
  const ok = (s: string, d: boolean) =>
    s.length > 0 &&
    Array.from(s).every(
      (c) => (c >= "a" && c <= "z") || (c >= "A" && c <= "Z") || (d && c >= "0" && c <= "9"),
    );
  return (
    head.length >= 2 &&
    head.length <= 3 &&
    ok(head, false) &&
    rest.every((p) => p.length <= 8 && ok(p, true))
  );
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
      ? orchestratorHeaderLines(ref, r, workerFindings)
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

function codexWorkdir(ws: LaunchWorkspace, repoDir: string): string {
  if (ws.strategy === "worktree") deferNow("codex worktree strategy refusal needs Python");
  const abs = resolve(
    ws.strategy === "existing_worktree" && ws.worktreePath !== undefined
      ? join(repoDir, ws.worktreePath)
      : repoDir,
  );
  if (!isDir(abs)) deferNow("missing codex workdir needs Python");
  return abs;
}

function readSpecOrFail(
  specPath: string,
  catalogPath: string,
  cliAvailable: string | undefined,
  cliHarness: string | undefined,
  env: DispatchEnv,
): ParsedLaunchSpec | DispatchResult {
  const spec = readCatalogSpec(specPath, env.cwd, catalogPath, env.assetsPath, cliAvailable);
  if (!("errors" in spec)) return spec;
  const shown = spec.errors.map((e) => `error: ${e}`);
  if (shown.length > 10)
    shown.splice(10, Infinity, `\u2026 ${shown.length - 10} more (rerun with --full)`);
  const cleaned = cleanupStaleLaunchPayloads(resolve(env.cwd, specPath), cliHarness);
  return handled(1, [
    ...shown,
    ...cleaned,
    `error: ${spec.errors.length} problem(s); action: fix ${specPath} and rerun launch`,
  ]);
}

type BuiltLaunch = {
  payload: LaunchPayload;
  compiled: briefs.Compiled | undefined;
  phaseRef: string | undefined;
  repoBase: string;
};

function assembleHeader(
  input: briefs.LaunchInput,
  planPath: string | undefined,
  selfReview: string,
  lang: string,
  phaseRef: string | undefined,
  repoBase: string,
): string[] {
  const { spec, r, assets, env } = input;
  const header = buildHeader(
    spec,
    `${r.provider}/${r.model} @ ${r.effort}`,
    r,
    reviewerDegradation(r).degLine,
    escalationFindings(assets),
  );
  if (spec.role === "implementer" && !spec.compiled) {
    header.push(`worker self-review: ${selfReview} (references/brief-template.md)`);
  }
  if (planPath !== undefined) header.push(planHandoffLine(planPath, spec.multiItem, env));
  header.push(`OWNER_LANGUAGE: ${lang}`);
  if (phaseRef !== undefined) header.push(...orchestratorCloseLines(phaseRef, repoBase, env));
  if (planPath !== undefined && spec.multiItem) header.push(...multiItemPlanLines(planPath, env));
  return header;
}

function buildPayload(
  input: briefs.LaunchInput,
  planPath: string | undefined,
): BuiltLaunch | DispatchResult {
  const { spec, r, assets, fields: policyFields, slug, repoDir, env, options } = input;
  const rawSelf =
    policyFields.get("Worker-self-review") ?? preference(assets, "worker_self_review");
  const selfReview = typeof rawSelf === "string" && SELF_REVIEW.has(rawSelf) ? rawSelf : "cheap";
  const prefLang = preference(assets, "owner_language");
  const lang = isLangTag(prefLang)
    ? prefLang
    : (policyFields.get("Owner-language") ?? "the owner's message language");
  const now = new Date();
  const clientRequestId = `launch-${slug}-${r.provider}-${r.model}-${r.effort}-${utcStamp(now)}`;
  const rawBase = basename(trimEdge(repoDir, (c) => c === "/" || c === "\\")) || "unknown";
  const repoBase = launchRepoBase(rawBase, spec, assets, policyFields, repoDir, env);
  const phaseRef = computePhaseRef(spec, options.ref, clientRequestId);
  const header = assembleHeader(input, planPath, selfReview, lang, phaseRef, repoBase);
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
  if (!r.isCodex) return { payload, compiled, phaseRef, repoBase };
  const workdir = codexWorkdir(spec.workspace, repoDir);
  const cmd = formatCodexCommand({
    workdir,
    modelId: r.model,
    effort: r.effort,
    serviceTier: r.serviceTier,
    prompt: message,
    codexHome: env.env?.CODEX_HOME ?? null,
  });
  return {
    compiled,
    phaseRef,
    repoBase,
    payload: {
      ...payload,
      harness: "codex",
      cwd: workdir,
      argv: cmd.argv,
      command: cmd.command,
      ...(cmd.codexHome !== undefined ? { codexHome: cmd.codexHome } : {}),
    },
  };
}

function finishDispatch(
  specAbs: string,
  spec: ParsedLaunchSpec,
  r: ResolvedOffer,
  built: BuiltLaunch,
  cliHarness: string | undefined,
  slug: string,
  env: DispatchEnv,
): DispatchResult {
  const { payload, compiled, phaseRef, repoBase } = built;
  const outPath = defaultPayloadPath(specAbs, cliHarness ?? (spec.harness || null));
  try {
    writeLaunchPayloadFile(
      outPath,
      renderLaunchPayload(payload, r.harness !== "t3" && r.harness !== "codex"),
    );
  } catch (e) {
    return handled(1, [
      `error: cannot write payload to ${outPath}: ${e instanceof Error ? e.message : String(e)}`,
      "error: 1 problem(s); action: pass a writable file path to --out and rerun launch",
    ]);
  }
  const report = compiled?.record(outPath);
  if (report && report.status === "handled" && report.exitCode !== 0) return report;
  finishLaunchLocks(specAbs, env);
  if (report) return report;
  const deg = reviewerDegradation(r);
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
    outPath,
    harness: r.harness,
    isCodex: r.isCodex,
    sameRungs: r.sameRungs,
    switchRung: r.switchRung ?? null,
    phaseRef: phaseRef ?? null,
    assetsPath: env.assetsPath,
    defaultAssetsPath: defaultAssetsPath(env),
    reviewerLines: deg.lines,
    reviewerActionSuffix: deg.actionSuffix,
    preNotes: r.preNotes,
    notes: r.notes,
  });
  return handled(0, out.stdout, out.stderr);
}

function requireSupportedSpec(spec: ParsedLaunchSpec, options: briefs.BriefOptions): void {
  if (!spec.compiled && (options.paths.length || options.ref !== undefined))
    deferNow("manual launch with paths or ref");
  if (spec.compiled) briefs.requireBriefPaths(options);
  if (spec.repo?.startsWith("~") === true) deferNow("tilde repo path");
}

export function dispatchLaunch(
  specPath: string,
  catalogPath: string,
  cliAvailable: string | undefined,
  cliHarness: string | undefined,
  env: DispatchEnv,
  options: briefs.BriefOptions = { paths: [] },
): DispatchResult {
  if (specPath.includes("\0")) deferNow("path needs Python");
  const spec = readSpecOrFail(specPath, catalogPath, cliAvailable, cliHarness, env);
  if ("status" in spec) return spec;
  requireSupportedSpec(spec, options);
  const specAbs = resolve(env.cwd, specPath);
  const planPath = spec.plan !== undefined ? resolvePlanPath(specAbs, spec.plan) : undefined;
  const slug = slugOf(spec.title);
  if (planPath !== undefined) checkPlanPause(planPath);
  else requireNoPause(join(dirname(resolve(env.assetsPath)), "plans"), options.ref ?? slug);
  if (planPath !== undefined) {
    const failed = checkManagedPlan(
      planPath,
      spec.multiItem,
      specAbs,
      cliHarness,
      spec.harness,
      env,
    );
    if (failed !== undefined) return failed;
  }
  const assets = canSkipProbe(env.assetsPath, env);
  if (assets === undefined) deferNow("probe runs before launch resolution");
  const repoDir = spec.repo !== undefined ? resolve(dirname(specAbs), spec.repo) : env.cwd;
  const policy = spec.compiled
    ? briefs.selectedPolicy(repoDir, env)
    : loadPolicy(repoDir, (f: PolicyFile): Uint8Array | undefined =>
        existsSync(join(repoDir, f)) ? readFileSync(join(repoDir, f)) : undefined,
      );
  if (policy.found && policy.errors.length > 0) deferNow("repository policy needs Python");
  if (policy.fields.has("Review-skip")) deferNow("policy review skip");
  const r = resolveLaunchModel({
    spec,
    env,
    cliAvailable,
    cliHarness,
    noProbe: true,
    briefOutput: false,
  });
  if (r.kind !== "resolved")
    return handled(r.exitCode, [...r.preNotes, ...r.notes, ...(r.errors ?? []), action(r.action)]);
  if (resolveLaunchHarness(cliHarness, spec.harness).isCodex && r.provider !== "codex")
    deferNow("non-default codex instance requires profile check");
  const { fields } = policy;
  const built = buildPayload(
    { spec, r, assets, fields, slug, repoDir, env, options, specAbs },
    planPath,
  );
  if ("status" in built) return built;
  return finishDispatch(specAbs, spec, r, built, cliHarness, slug, env);
}
