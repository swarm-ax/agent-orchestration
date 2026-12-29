// Wires `launch-spec`, `launch-resolve`, and `launch-payload` for `orch launch` (LN-4/LN-5, #618).
// Handles implementer, reviewer, and orchestrator dispatches whose assets require no live probe.
import { dirname, resolve } from "node:path";

import {
  buildPayload,
  launchRotationLimit,
  reportBriefPreview,
  slugOf,
  type BuiltLaunch,
} from "./launch-build.ts";
import * as briefs from "./launch-compiled.ts";
import {
  checkStaticProbe,
  finishCheckedStaticProbe,
  finishLaunchLocks,
  launchGateLedger,
  type OutputTarget,
} from "./launch-execution.ts";
import {
  formatLaunchOutput,
  renderLaunchPayload,
  safeRealPath,
  writeLaunchPayloadFile,
} from "./launch-payload.ts";
import { prepareLaunch, staticLaunchAssets } from "./launch-prepare.ts";
import { resolveLaunchModel } from "./launch-resolve.ts";
import { checkResumeGate } from "./launch-resume-gate.ts";
import * as roles from "./launch-roles.ts";
import { deferNow, handled, type DispatchEnv, type DispatchResult } from "./result.ts";

type ResolvedOffer = Extract<ReturnType<typeof resolveLaunchModel>, { kind: "resolved" }>;

function finishDispatch(
  specAbs: string,
  spec: briefs.LaunchInput["spec"],
  r: ResolvedOffer,
  built: BuiltLaunch,
  target: OutputTarget,
  slug: string,
  env: DispatchEnv,
  options: briefs.BriefOptions,
  rotationLimit: () => number,
  resumeGate?: string | null,
): DispatchResult {
  const { payload, compiled, phaseRef, repoBase } = built;
  const { path: outPath, display } = target;
  const gate = launchGateLedger(specAbs, env, rotationLimit, options.ledger);
  if (gate !== undefined && safeRealPath(gate.realLedger) === safeRealPath(outPath))
    deferNow("ledger path matches payload path");
  const writePayload = (): void => {
    writeLaunchPayloadFile(
      outPath,
      renderLaunchPayload(payload, r.harness !== "t3" && r.harness !== "codex"),
    );
  };
  let report: DispatchResult | undefined;
  if (compiled?.record !== undefined) {
    report = compiled.record(outPath, writePayload, () => finishCheckedStaticProbe(env));
  } else {
    finishCheckedStaticProbe(env);
    try {
      writePayload();
    } catch (e) {
      return handled(1, [
        `error: cannot write payload to ${outPath}: ${e instanceof Error ? e.message : String(e)}`,
        "error: 1 problem(s); action: pass a writable file path to --out and rerun launch",
      ]);
    }
  }
  if (report !== undefined && (report.status === "defer" || report.exitCode !== 0)) return report;
  const warning = finishLaunchLocks(
    specAbs,
    env,
    rotationLimit,
    options.ledger,
    options.clock?.stamp,
    resumeGate,
  );
  if (report !== undefined) {
    if (warning === undefined) return report;
    const actionStart = report.stdout.lastIndexOf("\naction: ") + 1;
    return {
      status: "handled",
      exitCode: report.exitCode,
      stdout:
        report.stdout.slice(0, actionStart) + warning + "\n" + report.stdout.slice(actionStart),
      stderr: report.stderr,
    };
  }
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
  if (warning !== undefined) out.stdout.splice(-1, 0, warning);
  return handled(0, out.stdout, out.stderr);
}

function requireSupportedSpec(
  spec: briefs.LaunchInput["spec"],
  options: briefs.BriefOptions,
): void {
  if (!spec.compiled && options.ref !== undefined) deferNow("manual launch with ref");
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
  const ready = prepareLaunch(specPath, catalogPath, cliAvailable, cliHarness, env, options);
  if ("status" in ready) return ready;
  const { spec, specAbs, target } = ready;
  const slug = slugOf(spec.title);
  const path =
    spec.plan === undefined
      ? undefined
      : roles.resolvePlanPath(specAbs, spec.plan, env.env?.HOME ?? process.env.HOME);
  const plan = roles.checkLaunchPlan(path, spec.multiItem, options, target, env, spec.title);
  if (plan.report !== undefined) return plan.report;
  const dispatch = dispatchCheckedPlan(
    ready,
    slug,
    plan.path,
    cliAvailable,
    cliHarness,
    env,
    options,
  );
  if (dispatch.status === "defer" || plan.notes.length === 0) return dispatch;
  const notes = plan.notes.join("\n") + "\n";
  const preview = options.printBrief === true;
  return {
    status: "handled",
    exitCode: dispatch.exitCode,
    stdout: preview ? dispatch.stdout : notes + dispatch.stdout,
    stderr: preview ? notes + dispatch.stderr : dispatch.stderr,
  };
}

function dispatchCheckedPlan(
  ready: Exclude<ReturnType<typeof prepareLaunch>, DispatchResult>,
  slug: string,
  planPath: string | undefined,
  cliAvailable: string | undefined,
  cliHarness: string | undefined,
  env: DispatchEnv,
  options: briefs.BriefOptions,
): DispatchResult {
  const { spec, specAbs, target, parent } = ready;
  requireSupportedSpec(spec, options);
  const assets = staticLaunchAssets(env.assetsPath, env);
  if (assets === undefined) deferNow("probe runs before launch resolution");
  const repoDir = spec.repo !== undefined ? resolve(dirname(specAbs), spec.repo) : env.cwd;
  const policy = briefs.selectedPolicy(repoDir, env);
  const excludeProviders = briefs.reviewExclusions(spec, policy.fields, options.paths);
  const r = resolveLaunchModel({
    spec,
    env,
    cliAvailable,
    cliHarness,
    excludeProviders,
    noProbe: true,
    briefOutput: options.printBrief ?? false,
    clock: options.clock,
    ledger: options.ledger,
  });
  if (r.kind !== "resolved") {
    if (options.printBrief === true || options.resume !== undefined)
      deferNow("execution mode model refusal needs Python");
    if (options.out !== undefined)
      deferNow("explicit output cleanup after model selection needs Python");
    if (r.kind === "no-dispatchable-model" || r.kind === "no-offers") {
      return roles.finishLaunchRefusal(
        { ...r, kind: r.kind },
        spec,
        specAbs,
        target,
        repoDir,
        assets,
        policy.fields,
        env,
        options,
      );
    }
    return roles.formatResolveFailure(r, specAbs, cliHarness, spec.harness);
  }
  const { fields } = policy;
  if (options.resume !== undefined) checkStaticProbe(env);
  const resumeGate =
    options.resume === undefined
      ? undefined
      : checkResumeGate(specAbs, env, options.ledger, () =>
          briefs.launchRepo({ fields, repoDir, env }, assets),
        );
  const rotationLimit = () => launchRotationLimit(assets);
  const built = buildPayload(
    { spec, r, assets, fields, slug, parent, repoDir, env, options, specAbs, rotationLimit },
    planPath,
    target,
  );
  if (options.printBrief === true) return reportBriefPreview(built, r, env);
  if ("status" in built) return built;
  return finishDispatch(
    specAbs,
    spec,
    r,
    built,
    target,
    slug,
    env,
    options,
    rotationLimit,
    resumeGate,
  );
}
