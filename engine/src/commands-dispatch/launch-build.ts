import { basename } from "node:path";

import { checkStorage } from "../commands/ledger/log-assets.ts";
import { ROTATE_BYTES } from "../commands/ledger/store.ts";
import { isWholeDecimal, preference, type YamlMap } from "../core/entry.ts";
import * as briefs from "./launch-compiled.ts";
import {
  buildCodexPayload,
  finishCheckedStaticProbe,
  launchLanguage,
  refuseExecution,
  type OutputTarget,
} from "./launch-execution.ts";
import {
  formatCompiledLaunchOutput,
  t3WorkspaceStrategy,
  type LaunchPayload,
} from "./launch-payload.ts";
import * as roles from "./launch-roles.ts";
import type { ParsedLaunchSpec } from "./launch-spec.ts";
import type { DispatchEnv, DispatchResult } from "./result.ts";

const SELF_REVIEW = new Set(["none", "cheap", "full"]);
type ResolvedOffer = roles.ResolvedOffer;

/** Python command settings use the raw assets ledger preferences. */
export function launchRotationLimit(assets: YamlMap): number {
  checkStorage(assets);
  const ledger = preference(assets, "ledger");
  const value = preference(assets, "ledger.rotate_bytes");
  return ledger instanceof Map &&
    !isWholeDecimal(ledger, "rotate_bytes") &&
    typeof value === "number" &&
    Number.isInteger(value) &&
    value >= 0
    ? value
    : ROTATE_BYTES;
}

function trimEdge(s: string, match: (c: string) => boolean): string {
  let a = 0;
  let b = s.length;
  while (a < b && match(s[a] ?? "")) a++;
  while (b > a && match(s[b - 1] ?? "")) b--;
  return s.slice(a, b);
}

export function slugOf(title: string): string {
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

export type BuiltLaunch = {
  payload: LaunchPayload;
  compiled: briefs.Compiled | undefined;
  phaseRef: string | undefined;
  repoBase: string;
};

export function buildPayload(
  input: briefs.LaunchInput,
  planPath: string | undefined,
  target: OutputTarget,
): BuiltLaunch | DispatchResult {
  const { spec, r, assets, fields: policyFields, slug, repoDir, env, options } = input;
  const rawSelf =
    policyFields.get("Worker-self-review") ?? preference(assets, "worker_self_review");
  const selfReview = typeof rawSelf === "string" && SELF_REVIEW.has(rawSelf) ? rawSelf : "cheap";
  const lang = launchLanguage(
    preference(assets, "owner_language"),
    policyFields.get("Owner-language"),
    options.language,
  );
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
    ? briefs.compileLaunch({ ...input, phaseRef }, header, selfReview, now, () =>
        finishCheckedStaticProbe(env),
      )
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
  const ready =
    r.isCodex && options.printBrief !== true
      ? buildCodexPayload(payload, r, spec.workspace, repoDir, env, options)
      : payload;
  if (typeof ready === "string") {
    finishCheckedStaticProbe(env);
    return refuseExecution(target, ready);
  }
  return { payload: ready, compiled, phaseRef, repoBase };
}

export function reportBriefPreview(
  built: { payload: LaunchPayload } | DispatchResult,
  r: ResolvedOffer,
  env: DispatchEnv,
): DispatchResult {
  finishCheckedStaticProbe(env);
  if ("status" in built) return built;
  const degraded = roles.reviewerDegradation(r);
  const report = formatCompiledLaunchOutput({
    roleHeading: r.roleHeading,
    reviewerLines: degraded.lines,
    reviewerActionSuffix: degraded.actionSuffix,
    requested: `${r.ref} (service_tier=${r.serviceTier})`,
    preNotes: r.preNotes,
    notes: r.notes,
    isCodex: r.isCodex,
    plain: false,
    printBrief: true,
  });
  return {
    status: "handled",
    exitCode: 0,
    stdout: built.payload.message,
    stderr: report.stdout.join("\n") + "\n",
  };
}
