import { planTexts } from "../commands-dispatch/pause-check.ts";
import { scanPlanText } from "../commands/plans/plan-file.ts";
import { isClosed } from "../commands/plans/table.ts";
import { strip } from "../core/yaml.ts";
import { detectDiscoveryHarness } from "../host/discovery-harness.ts";
import { pythonRegex } from "../parity/regex.ts";
import { ownerThreadOf } from "../plan-catalog/pauses.ts";
import { scanFieldValues } from "../plan-catalog/queries.ts";
import type { SelectHost } from "./select-host.ts";
import { deferNow, type RoutingEnv } from "./types.ts";

const asciiThread = pythonRegex(String.raw`^[!-~]{1,200}\Z`);
const asciiSpace = pythonRegex(String.raw`[\t-\r ]`);
export const reportsTo = new Set(["reports to"]);

export function stripTicks(value: string): string {
  let start = 0;
  let end = value.length;
  while (start < end && value[start] === "`") start += 1;
  while (end > start && value[end - 1] === "`") end -= 1;
  return value.slice(start, end);
}

function validTarget(raw: string, thread: string): string | undefined {
  if (raw === "" || raw.length > 200 || raw.includes("\ufffd")) return undefined;
  if (raw.startsWith("<") && raw.endsWith(">")) return undefined;
  if (raw === thread || raw.includes(",") || raw.includes("|") || asciiSpace.test(raw))
    return undefined;
  if (!asciiThread.test(raw)) deferNow("coordinator target needs Python");
  return raw;
}

/** Format a coordinator approval prompt matching `orch_coordinator_routing.approval`. */
export function coordinatorApproval(
  target: string,
  question: string,
  defaultAnswer: string,
): string {
  return (
    `ask coordinator ${target}: ${question}; default: ${defaultAnswer}; ` +
    "record in plan; keep working; hold irreversible or outward-facing actions"
  );
}

/**
 * Port of `orch_coordinator_routing.coordinator` without an explicit `--plan`.
 * Returns the coordinator thread ID when exactly one open, owned plan matches;
 * defers on unreadable, symlinked, malformed, or non-ASCII plan/thread inputs.
 */
export function coordinatorTarget(
  host: SelectHost,
  env: RoutingEnv,
  harness: string,
): string | undefined {
  const marker =
    harness === "t3" ? "T3CODE_THREAD_ID" : harness === "codex" ? "CODEX_THREAD_ID" : "";
  const thread = strip(env.env[marker] ?? "");
  if (thread === "") return undefined;
  if (!asciiThread.test(thread) || thread.includes(",") || thread.includes("|"))
    deferNow("coordinator thread needs Python");
  const matches: (string | undefined)[] = [];
  for (const { text } of planTexts(host.queryPlansDir ?? host.plansDir, host.journal)) {
    const plan = scanPlanText(text);
    if (plan.span === undefined || isClosed(plan)) continue;
    if (ownerThreadOf(plan.plain, plan.span) !== thread) continue;
    const values = scanFieldValues(plan.plain.slice(0, plan.span[1]), reportsTo);
    const target =
      values.length === 1 ? validTarget(stripTicks(values[0] ?? ""), thread) : undefined;
    matches.push(target);
  }
  return matches.length === 1 ? matches[0] : undefined;
}

export function escalationCoordinator(host: SelectHost, env: RoutingEnv): string | undefined {
  return coordinatorTarget(host, env, detectDiscoveryHarness(env.env) ?? "");
}
