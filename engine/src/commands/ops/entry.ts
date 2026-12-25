import { runCheck } from "./check.ts";
import { runOperatorTurn } from "./operator-turn.ts";
import type { OpsCommandResult, OpsContext } from "./result.ts";
import { runUsage } from "./usage.ts";

export { runDiscover, type DiscoverResult } from "./discover.ts";
export type { OpsCommandResult, OpsContext } from "./result.ts";

type Handler = (argv: readonly string[], ctx: OpsContext) => OpsCommandResult;
const HANDLERS: Record<string, Handler> = {
  usage: runUsage,
  check: runCheck,
  "operator-turn": runOperatorTurn,
};

export function runOpsCommand(
  command: string,
  argv: readonly string[],
  ctx: OpsContext,
): OpsCommandResult {
  const handler = Object.hasOwn(HANDLERS, command) ? HANDLERS[command] : undefined;
  return handler?.(argv, ctx) ?? { status: "defer", reason: "not a Slice C5 command" };
}
