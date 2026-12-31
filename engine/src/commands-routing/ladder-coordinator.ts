import { isClosed } from "../commands/plans/table.ts";
import { strip } from "../core/yaml.ts";
import { detectDiscoveryHarness } from "../host/discovery-harness.ts";
import { pythonRegex } from "../parity/regex.ts";
import { ownerThreadOf } from "../plan-catalog/pauses.ts";
import { scanFieldValues } from "../plan-catalog/queries.ts";
import { readablePlans } from "./readable-plans.ts";
import type { SelectHost } from "./select-host.ts";
import type { RoutingEnv } from "./types.ts";

// `_thread_id`: up to 200 printable characters with no space, comma or bar.
const threadId = pythonRegex(String.raw`^[^\p{C}\p{Z},|]{1,200}\Z`, "u");
const reportsTo = new Set(["reports to"]);

function stripTicks(value: string): string {
  let start = 0;
  let end = value.length;
  while (start < end && value[start] === "`") start += 1;
  while (end > start && value[end - 1] === "`") end -= 1;
  return value.slice(start, end);
}

function validTarget(raw: string, thread: string): string | undefined {
  if (!threadId.test(raw) || raw.includes("\ufffd") || raw === thread) return undefined;
  return raw.startsWith("<") && raw.endsWith(">") ? undefined : raw;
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
 * Returns the coordinator thread ID when exactly one open, owned plan matches. It
 * never defers on a plan; the journal rechecks the answer, which a receipt may depend on.
 */
export function coordinatorTarget(
  host: SelectHost,
  env: RoutingEnv,
  harness: string,
): string | undefined {
  const marker =
    harness === "t3" ? "T3CODE_THREAD_ID" : harness === "codex" ? "CODEX_THREAD_ID" : "";
  const thread = strip(env.env[marker] ?? "");
  if (!threadId.test(thread)) return undefined;
  const folder = host.queryPlansDir ?? host.plansDir;
  const target = namedCoordinator(folder, thread);
  host.journal.addCheck(() => namedCoordinator(folder, thread) === target);
  return target;
}

function namedCoordinator(folder: string, thread: string): string | undefined {
  const matches: (string | undefined)[] = [];
  for (const plan of readablePlans(folder)) {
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
