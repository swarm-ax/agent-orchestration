import { planTexts } from "../commands-dispatch/pause-check.ts";
import { scanPlanText } from "../commands/plans/plan-file.ts";
import { isClosed } from "../commands/plans/table.ts";
import { strip } from "../core/yaml.ts";
import { pythonRegex } from "../parity/regex.ts";
import { ownerThreadOf } from "../plan-catalog/pauses.ts";
import { scanFieldValues } from "../plan-catalog/queries.ts";
import type { SelectHost } from "./select-host.ts";
import { deferNow, type RoutingEnv } from "./types.ts";

const asciiThread = pythonRegex(String.raw`^[!-~]{1,200}\Z`);
const reportsTo = new Set(["reports to"]);

/** The default switch asks the user unless exactly one open, owned plan names a coordinator. */
export function requireUserSwitch(host: SelectHost, env: RoutingEnv, harness: string): void {
  const marker =
    harness === "t3" ? "T3CODE_THREAD_ID" : harness === "codex" ? "CODEX_THREAD_ID" : "";
  const thread = strip(env.env[marker] ?? "");
  if (thread === "") return;
  if (!asciiThread.test(thread) || thread.includes(",") || thread.includes("|"))
    deferNow("coordinator thread needs Python");
  const owned = [];
  for (const { text } of planTexts(host.plansDir, host.journal)) {
    const plan = scanPlanText(text);
    if (plan.span === undefined || isClosed(plan)) continue;
    if (ownerThreadOf(plan.plain, plan.span) === thread)
      owned.push(plan.plain.slice(0, plan.span[1]));
  }
  const [head] = owned;
  if (owned.length === 1 && head !== undefined && scanFieldValues(head, reportsTo).length !== 0)
    deferNow("a plan may name the coordinator for the switch");
}
