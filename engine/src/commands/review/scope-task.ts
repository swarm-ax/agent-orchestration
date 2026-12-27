import { resolve } from "node:path";

import { isAscii, isPrintable } from "../../commands-dispatch/pycompat.ts";
import { assetsPath, preference } from "../../core/entry.ts";
import { handled, type CommandResult } from "../shared/result.ts";
import { named, readAssetsFile, type Row } from "./node-round-helpers.ts";
import { selectedPolicy, typed } from "./round-policy.ts";
import type { ScopeCommandContext } from "./scope-cli.ts";

const defer = (reason: string): CommandResult => ({ status: "defer", reason });

function brief(a: Row, fields: ReadonlyMap<string, string>, custom: boolean): CommandResult {
  const outcome = named(a.outcome) ?? "";
  const stop = named(a.stop) ?? "";
  if (!isAscii(outcome) || !isAscii(stop)) return defer("scope Unicode brief");
  if ([outcome, stop].some((value) => value.trim() === "" || !isPrintable(value)))
    return handled(1, [
      "action: pass a one-line --outcome and --stop criterion for the implementation brief",
    ]);
  if (custom || fields.has("Tick")) return defer("scope custom brief options");
  const implement = fields.get("Implement");
  const review = fields.get("Review");
  return handled(0, [
    `Outcome: ${outcome.trim()}`,
    `Stop criterion: ${stop.trim()}`,
    `OWNER_LANGUAGE: ${fields.get("Owner-language") ?? "the owner's message language"}`,
    ...(implement === undefined || implement === "" ? [] : [`Implement: ${implement}`]),
    "Review: return the committed range, effective author setting and verification evidence",
    ...(review === undefined || review === "" ? [] : [`Review policy: ${review}`]),
    "Supervision: handle completion in the delivery turn; tick every 30 min if needed",
    "action: select --role implementer and dispatch the worker with this brief",
  ]);
}

function taskAssets(a: Row, ctx: ScopeCommandContext) {
  const path = resolve(
    ctx.cwd,
    named(a.assets) ?? assetsPath(ctx.env, ctx.home ?? ctx.env.HOME ?? ""),
  );
  return readAssetsFile(path).map;
}

export function routeTask(
  a: Row,
  root: string,
  ctx: ScopeCommandContext,
): CommandResult | undefined {
  if (a.task === null) return undefined;
  if (a.role === null || a.risk === null) return defer("scope --task needs Python");
  if (a.task !== "implementation" || a.role !== "orchestrator" || a.risk !== "high")
    return undefined;
  try {
    const policy = selectedPolicy(root, false, { ...ctx.env })[1];
    const raw = policy.fields.get("Surface");
    const surface = raw === undefined ? undefined : typed("Surface", raw);
    if (policy.invalidFields.has("Surface") || (raw !== undefined && !surface))
      return defer("scope invalid Surface policy");
    const config = taskAssets(a, ctx);
    const setting = surface?.[0].get("delegate_high_risk");
    if (setting !== undefined && typeof setting !== "boolean")
      return defer("scope invalid Surface option");
    if ((setting ?? preference(config, "surface.delegate_high_risk")) !== true) return undefined;
    if (policy.invalidFields.size > 0) return defer("scope invalid brief policy");
    const custom =
      preference(config, "owner_language") !== undefined ||
      preference(config, "tick") !== undefined;
    return brief(a, policy.fields, custom);
  } catch {
    return defer("scope task policy unavailable");
  }
}
