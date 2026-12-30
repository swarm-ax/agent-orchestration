import { resolve } from "node:path";

import { assetsPath, preference, isWholeDecimal } from "../../core/assets.ts";
import { pyRepr } from "../../core/policy-text.ts";
import { effectiveAssets } from "../../host/harness-view.ts";
import { casefold } from "../../plan-catalog/states.ts";
import { effectiveHarness } from "../../reviewer-selection/provider-view.ts";
import { handled, type CommandResult } from "../shared/result.ts";
import { selectedPolicy, toplevel } from "./node-round-adapters.ts";
import { named, readAssetsFile, type Env, type Row } from "./node-round-helpers.ts";
import { pythonRegex, typed } from "./round-adapters.ts";

type ScopeCommandContext = { cwd: string; home?: string | undefined; env: Env };

const defer = (reason: string): CommandResult => ({ status: "defer", reason });

const unprintable = pythonRegex(String.raw`[\p{C}\p{Zl}\p{Zp}]|(?! )\p{Zs}`);
const workType = pythonRegex(String.raw`^[a-z][a-z0-9_-]*\Z`);
const signalName = pythonRegex(String.raw`^[\w.-]+\Z`);
const language = pythonRegex(String.raw`^[A-Za-z]{2,8}(?:-[A-Za-z0-9]{1,8})*\Z`);

function ownerLanguage(config: ReturnType<typeof taskAssets>, tag: string | undefined) {
  const preferred = preference(config, "owner_language");
  const policyLanguage =
    tag === undefined ? "the owner's message language" : language.test(tag) ? tag : "None";
  return typeof preferred === "string" && language.test(preferred) ? preferred : policyLanguage;
}

function brief(
  a: Row,
  fields: ReadonlyMap<string, string>,
  config: ReturnType<typeof taskAssets>,
): CommandResult {
  const outcome = named(a.outcome) ?? "";
  const stop = named(a.stop) ?? "";
  if ([outcome, stop].some((value) => value.trim() === "" || unprintable.test(value)))
    return handled(1, [
      "action: pass a one-line --outcome and --stop criterion for the implementation brief",
    ]);
  const owner = ownerLanguage(config, fields.get("Owner-language"));
  const local = preference(config, "tick");
  const minutes = preference(config, "tick.interval_minutes");
  const fallback =
    positive(minutes) && local instanceof Map && !isWholeDecimal(local, "interval_minutes")
      ? minutes
      : 30;
  const interval = projectInterval(fields.get("Tick"));
  const implement = fields.get("Implement");
  const review = fields.get("Review");
  return handled(0, [
    `Outcome: ${outcome.trim()}`,
    `Stop criterion: ${stop.trim()}`,
    `OWNER_LANGUAGE: ${owner}`,
    ...(implement === undefined || implement === "" ? [] : [`Implement: ${implement}`]),
    "Review: return the committed range, effective author setting and verification evidence",
    ...(review === undefined || review === "" ? [] : [`Review policy: ${review}`]),
    `Supervision: handle completion in the delivery turn; tick every ${positive(interval) ? interval : fallback} min if needed`,
    "action: select --role implementer and dispatch the worker with this brief",
  ]);
}

function taskAssets(a: Row, ctx: ScopeCommandContext) {
  const path = resolve(
    ctx.cwd,
    named(a.assets) ?? assetsPath(ctx.env, ctx.home ?? ctx.env.HOME ?? ""),
  );
  const harness = effectiveHarness(ctx.env, a.current_harness);
  return effectiveAssets(readAssetsFile(path, true).map, harness).assets;
}

/** HarnessAssets records the first repeated pool ID, in its original spelling. */
function duplicateProvider(config: ReturnType<typeof taskAssets>): string | undefined {
  const providers = config.get("providers");
  if (!Array.isArray(providers)) return undefined;
  const seen = new Set<string>();
  for (const pool of providers) {
    const id = pool instanceof Map ? pool.get("id") : undefined;
    if (typeof id !== "string" || id === "") continue;
    const key = casefold(id);
    if (seen.has(key)) return id;
    seen.add(key);
  }
  return undefined;
}

const positive = (v: unknown): v is number =>
  typeof v === "number" && Number.isInteger(v) && v > 0 && v < 2 ** 31;

function validTickOption(key: string, value: unknown): boolean {
  switch (key) {
    case "jitter_seconds":
      return value === 0 || positive(value);
    case "stall_minutes_by_work_type":
      return (
        value instanceof Map &&
        [...value].every(
          ([work, bound]) => typeof work === "string" && workType.test(work) && positive(bound),
        )
      );
    case "signals":
      return (
        Array.isArray(value) &&
        value.every((name) => typeof name === "string" && signalName.test(name))
      );
    default:
      return positive(value);
  }
}

/** Python discards the entire Tick map if any recognized option is invalid. */
function projectInterval(raw: string | undefined): unknown {
  const tick = raw === undefined ? undefined : typed("Tick", raw)?.[0];
  return tick && [...tick].every(([key, value]) => validTickOption(key, value))
    ? tick.get("interval_minutes")
    : undefined;
}

export function routeTask(
  a: Row,
  root: string,
  ctx: ScopeCommandContext,
): CommandResult | undefined {
  if (a.task === null) return undefined;
  if (a.role === null || a.risk === null)
    return handled(1, ["action: pass --role and --risk with --task"]);
  if (a.task !== "implementation" || a.role !== "orchestrator" || a.risk !== "high")
    return undefined;
  return highRisk(a, root, ctx);
}

function highRisk(a: Row, root: string, ctx: ScopeCommandContext): CommandResult | undefined {
  try {
    const config = taskAssets(a, ctx);
    const duplicate = duplicateProvider(config);
    if (duplicate !== undefined)
      return handled(1, [
        `action: duplicate canonical provider ID ${pyRepr(duplicate)} in assets.yaml; ` +
          "merge entries, keep the most restrictive state, and retry",
      ]);
    const top = toplevel({ cwd: root, env: ctx.env }) ?? root;
    const policy = selectedPolicy(top, false, { ...ctx.env })[1];
    const raw = policy.fields.get("Surface");
    const surface = raw === undefined ? undefined : typed("Surface", raw);
    if (
      policy.invalidFields.has("Surface") ||
      (raw !== undefined && !surface) ||
      (surface &&
        Array.from(surface[0]).some(([key, value]) =>
          key.startsWith("orchestrator_min_") ? !positive(value) : typeof value !== "boolean",
        ))
    )
      return handled(1, ["action: repair the repository's surface policy and rerun scope"]);
    const setting = surface?.[0].get("delegate_high_risk");
    const delegate =
      typeof setting === "boolean"
        ? setting
        : preference(config, "surface.delegate_high_risk") === true;
    if (!delegate) return undefined;
    return brief(a, policy.fields, config);
  } catch {
    return defer("scope task policy unavailable");
  }
}
