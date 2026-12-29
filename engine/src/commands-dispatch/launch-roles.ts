// Role-specific header, plan validation, and pause helpers for `orch launch` (LN-5b, #618).
import { createHash } from "node:crypto";
import { lstatSync, readFileSync, readlinkSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";

import { runPlanCheck } from "../commands-plans/plan-check.ts";
import { aliasRepo, repoAliases, validRepoName } from "../commands/landing/identity.ts";
import { logCheckoutRepo } from "../commands/ledger/log-repo.ts";
import { preference, type YamlMap } from "../core/entry.ts";
import { cleanupStaleLaunchPayloads, safeRealPath } from "./launch-payload.ts";
import type { LaunchResolveResult } from "./launch-resolve.ts";
import type { ParsedLaunchSpec } from "./launch-spec.ts";
import { shellQuote } from "./pycompat.ts";
import { action, deferNow, handled, type DispatchEnv, type DispatchResult } from "./result.ts";

type ResolvedOffer = Extract<LaunchResolveResult, { kind: "resolved" }>;
type ResolveFailure = Exclude<LaunchResolveResult, { kind: "resolved" }>;

const PAUSE_MARKER = "<!-- orch:paused ";
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

function pyRealPath(raw: string): string {
  const queue = raw.split("/");
  const resolved: string[] = [];
  let hops = 0;
  while (queue.length > 0) {
    const seg = queue.shift() ?? "";
    if (seg === "" || seg === ".") continue;
    if (seg === "..") {
      resolved.pop();
      continue;
    }
    const candidate = `/${[...resolved, seg].join("/")}`;
    let st;
    try {
      st = lstatSync(candidate);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "ENOTDIR") {
        resolved.push(seg);
        continue;
      }
      return deferNow("plan path needs Python");
    }
    if (!st.isSymbolicLink()) {
      resolved.push(seg);
      continue;
    }
    if (++hops > 40) deferNow("plan path symlink loop");
    let target: string;
    try {
      target = utf8.decode(readlinkSync(candidate, { encoding: "buffer" }));
    } catch {
      return deferNow("plan path needs Python");
    }
    if (target.includes("\0")) deferNow("plan path needs Python");
    if (target.startsWith("/")) resolved.length = 0;
    queue.unshift(...target.split("/"));
  }
  return `/${resolved.join("/")}`;
}

export function resolvePlanPath(specAbs: string, plan: string): string {
  if (
    plan.startsWith("~") ||
    plan.includes("\0") ||
    (plan.startsWith("//") && !plan.startsWith("///"))
  )
    deferNow("plan path needs Python");
  return pyRealPath(isAbsolute(plan) ? plan : `${dirname(specAbs)}/${plan}`);
}

export function checkPlanPause(planPath: string): void {
  let info;
  try {
    info = statSync(planPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    deferNow("plan pause state unreadable");
  }
  if (!info.isFile()) deferNow("plan pause state unreadable");
  let text: string;
  try {
    text = utf8.decode(readFileSync(planPath));
  } catch {
    deferNow("plan pause state unreadable");
  }
  if (text.includes(PAUSE_MARKER)) deferNow("plan may pause this launch");
}

export function checkManagedPlan(
  planPath: string,
  multiItem: boolean,
  specAbs: string,
  cliHarness: string | undefined,
  specHarness: string,
  env: DispatchEnv,
): DispatchResult | undefined {
  const args = multiItem ? ["--multi-item", planPath] : [planPath];
  if (env.assetsPath !== "") args.push("--assets", env.assetsPath);
  const home = env.env?.HOME ?? process.env.HOME ?? "";
  const checked = runPlanCheck(args, {
    cwd: env.cwd,
    assetsPath: env.assetsPath,
    home,
    repoRoot: env.repoRoot,
    ...(env.env === undefined ? {} : { env: env.env }),
  });
  if (checked.status === "defer") deferNow(checked.reason);
  const lines = checked.stdout.endsWith("\n")
    ? checked.stdout.slice(0, -1).split("\n")
    : checked.stdout === ""
      ? []
      : checked.stdout.split("\n");
  if (checked.exitCode === 0 && (lines.at(-1)?.startsWith("action: ok; ") ?? false)) {
    return undefined;
  }
  const cleaned = cleanupStaleLaunchPayloads(specAbs, cliHarness ?? (specHarness || "t3"));
  return handled(1, [...cleaned, ...lines]);
}

export function defaultAssetsPath(env: DispatchEnv): string {
  const configured = env.env?.AGENT_ORCHESTRATION_ASSETS;
  if (configured !== undefined && configured !== "") return configured;
  return join(env.env?.HOME ?? process.env.HOME ?? "", ".config/agent-orchestration/assets.yaml");
}

function isCustomAssets(env: DispatchEnv): boolean {
  return safeRealPath(env.assetsPath) !== safeRealPath(defaultAssetsPath(env));
}

export function escalationFindings(assets: YamlMap): number {
  const raw: unknown = preference(assets, "escalation.findings");
  return typeof raw === "number" && Number.isInteger(raw) && raw >= 1 ? raw : 3;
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
    `escalate on (orch.py escalate): outcome rework | 3+ findings exposing a gap in your brief or plan (references/escalation.md) (workers: ${workerFindings}+) | a child's STATUS: ESCALATE`,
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

export function launchRepoBase(
  rawBase: string,
  spec: ParsedLaunchSpec,
  assets: YamlMap,
  policyFields: ReadonlyMap<string, string>,
  repoDir: string,
  env: DispatchEnv,
): string {
  if (!spec.compiled) return rawBase;
  const aliases = repoAliases(assets);
  const alias = (n: string) => aliasRepo(n, aliases) ?? n;
  const named = policyFields.get("Repo-name");
  if (named === undefined) {
    return logCheckoutRepo({ cwd: repoDir, env: env.env ?? {} }, alias) ?? rawBase;
  }
  try {
    if (validRepoName(named)) return alias(named);
  } catch {
    // Non-ASCII repository names need Python's validation.
  }
  return deferNow("Repo-name needs Python");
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

export function formatResolveFailure(
  r: ResolveFailure,
  specAbs: string,
  cliHarness: string | undefined,
  specHarness: string,
): DispatchResult {
  if (r.kind === "missing-effort-key") {
    const cleaned = cleanupStaleLaunchPayloads(specAbs, cliHarness ?? (specHarness || "t3"));
    return handled(r.exitCode, [
      ...(r.errors ?? []),
      ...cleaned,
      `error: 1 problem(s); action: ${r.action}`,
    ]);
  }
  return handled(r.exitCode, [...r.preNotes, ...r.notes, ...(r.errors ?? []), action(r.action)]);
}
