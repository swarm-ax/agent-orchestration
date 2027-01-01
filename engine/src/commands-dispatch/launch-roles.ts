// Reviewer and orchestrator header, output, and phase-ref helpers for `orch launch` (LN-5b2, #618).
import { createHash } from "node:crypto";
import { basename, join, resolve } from "node:path";

import { cleanupStaleLaunchPayloads, safeRealPath } from "./launch-payload.ts";
import type { LaunchResolveResult } from "./launch-resolve.ts";
import type { ParsedLaunchSpec } from "./launch-spec.ts";
import { shellQuote } from "./pycompat.ts";
import { action, handled, type DispatchEnv, type DispatchResult } from "./result.ts";

export { checkLaunchPlan } from "./launch-plan-gate.ts";
export { resolvePlanPath } from "./launch-plan-read.ts";

type ResolveFailure = Exclude<LaunchResolveResult, { kind: "resolved" }>;
export function formatResolveFailure(
  r: ResolveFailure,
  specAbs: string,
  cliHarness: string | undefined,
  specHarness: string,
): DispatchResult {
  const cleaned =
    r.kind === "missing-effort-key" || r.kind === "no-dispatchable-model"
      ? cleanupStaleLaunchPayloads(specAbs, cliHarness ?? (specHarness || "t3"))
      : [];
  if (r.kind === "missing-effort-key") {
    return handled(r.exitCode, [
      ...(r.errors ?? []),
      ...cleaned,
      `error: 1 problem(s); action: ${r.action}`,
    ]);
  }
  return handled(r.exitCode, [
    ...r.preNotes,
    ...r.notes,
    ...(r.errors ?? []),
    ...cleaned,
    action(r.action),
  ]);
}

export type ResolvedOffer = Extract<LaunchResolveResult, { kind: "resolved" }>;

export function defaultAssetsPath(env: DispatchEnv): string {
  const configured = env.env?.AGENT_ORCHESTRATION_ASSETS;
  if (configured !== undefined && configured !== "") return configured;
  return join(env.env?.HOME ?? process.env.HOME ?? "", ".config/agent-orchestration/assets.yaml");
}

function isCustomAssets(env: DispatchEnv): boolean {
  return safeRealPath(env.assetsPath) !== safeRealPath(defaultAssetsPath(env));
}

export function reviewerDegradation(r: ResolvedOffer): {
  degLine: string | undefined;
  lines: string[];
  actionSuffix: string;
} {
  const stage = r.reviewerStage;
  if (stage === undefined || stage === 1) {
    return { degLine: undefined, lines: [], actionSuffix: "" };
  }
  const rt = r.reviewerTier ?? "";
  const nativeReview = r.nativeReview === true;
  if (stage === 2) {
    return {
      degLine: "reviewer: same-family (different model, fresh context)",
      lines: nativeReview
        ? []
        : [
            `[note] same-family review: no different-family candidate meets ${rt}; using a different model with fresh context.`,
          ],
      actionSuffix: "; use a fresh review context",
    };
  }
  return {
    degLine: "reviewer: same-family (same-model, fresh context)",
    lines: [
      nativeReview
        ? "[note] same-family review (same-model, fresh context): using the implementer's model in a fresh context."
        : `[note] same-family review (same-model, fresh context): no other model meets ${rt}; using the implementer's model in a fresh context.`,
    ],
    actionSuffix: "; use a fresh review context",
  };
}

export function orchestratorHeaderLines(
  ref: string,
  r: ResolvedOffer,
  workerFindings: number,
): string[] {
  const escNoun = r.maxEscalations === 1 ? "escalation" : "escalations";
  return [
    "supervision: run orch.py board --mine <your-thread-id> at each phase boundary and follow its action",
    `model: ${ref} (rung 1 of ${r.sameRungs.length})`,
    `ladder: ${r.sameRungs.join(" -> ")}`,
    ...(r.switchRung !== undefined
      ? [`provider switch (phase boundary, ask the user first): ${r.switchRung}`]
      : []),
    `escalate on (orch.py escalate): outcome rework | ${r.unflaggedFindings ?? 3}+ findings exposing a gap in your brief or plan (references/escalation.md) (workers: ${workerFindings}+) | a child's STATUS: ESCALATE`,
    `escalation cap: at most ${r.maxEscalations} ${escNoun}; never step down mid-phase`,
  ];
}

function orchestratorCloseLines(phaseRef: string, repoBase: string, env: DispatchEnv): string[] {
  const logArgs = [
    "--role",
    "orchestrator",
    "--ref",
    phaseRef,
    "--repo",
    repoBase,
    ...(isCustomAssets(env) ? ["--assets", resolve(env.assetsPath)] : []),
  ];
  return [
    `phase close or handback: run orch.py log ${logArgs.map(shellQuote).join(" ")} --outcome <outcome> [--handback]`,
    "completion: handle native notices in the same turn; route non-notifying workers through the snapshot tick",
  ];
}

function itemAction(
  mode: "handoff" | "ready",
  planPath: string,
  flags: readonly string[],
  env: DispatchEnv,
): string {
  const abs = resolve(planPath);
  const target = basename(abs) === abs || abs.startsWith("-") ? `./${abs}` : abs;
  const args = [
    mode,
    target,
    ...flags,
    ...(isCustomAssets(env) ? ["--assets", resolve(env.assetsPath)] : []),
  ];
  return `orch.py item ${args.map(shellQuote).join(" ")}`;
}

function planHandoffLine(planPath: string, multiItem: boolean, env: DispatchEnv): string {
  const flag = multiItem ? "--multi-item" : "--check-plan";
  return `resume: run ${itemAction("handoff", planPath, [flag], env)} and follow its action`;
}

function multiItemPlanLines(planPath: string, env: DispatchEnv): string[] {
  return [
    `stage or hold: give select/defer --plan ${shellQuote(planPath)} and --ref <item-id>; apply the wakeup and advance independent items`,
    `ready work: run ${itemAction("ready", planPath, [], env)} and follow its action`,
    "completion: commit the verified result with item --complete-event <run-id> --thread <child-id> --state <state>; follow its action",
    "fallback: use tick --managed with the plan's thread snapshot; see references/supervision.md",
  ];
}

export function computePhaseRef(
  spec: ParsedLaunchSpec,
  cliRef: string | undefined,
  requestId: string,
): string | undefined {
  if (spec.role !== "orchestrator") return undefined;
  if (spec.compiled && cliRef !== undefined) return cliRef;
  return `orch-${createHash("sha256").update(requestId).digest("hex").slice(0, 24)}`;
}

export function finalizeHeader(
  base: string[],
  spec: ParsedLaunchSpec,
  planPath: string | undefined,
  selfReview: string,
  lang: string,
  phaseRef: string | undefined,
  repoBase: string,
  env: DispatchEnv,
): string[] {
  const header = [...base];
  if (spec.role === "implementer" && !spec.compiled) {
    header.push(`worker self-review: ${selfReview} (references/brief-template.md)`);
  }
  if (planPath !== undefined) header.push(planHandoffLine(planPath, spec.multiItem, env));
  header.push(`OWNER_LANGUAGE: ${lang}`);
  if (phaseRef !== undefined) header.push(...orchestratorCloseLines(phaseRef, repoBase, env));
  if (planPath !== undefined && spec.multiItem) header.push(...multiItemPlanLines(planPath, env));
  return header;
}
