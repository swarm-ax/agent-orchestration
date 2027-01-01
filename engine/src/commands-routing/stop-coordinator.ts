// The coordinator a `select` stop asks. A stop writes nothing, so it reads the plans as Python does
// whatever their names, bytes or text. `ladder-coordinator.ts` serves the calls that take a lock.
import { printableAnswer } from "../commands/landing/forge/forge-text.ts";
import { isClosed } from "../commands/plans/table.ts";
import { strip } from "../core/yaml.ts";
import { pythonRegex } from "../parity/regex.ts";
import { ownerThreadOf } from "../plan-catalog/pauses.ts";
import { scanFieldValues } from "../plan-catalog/queries.ts";
import { coordinatorApproval, reportsTo, stripTicks } from "./ladder-coordinator.ts";
import { readablePlans } from "./readable-plans.ts";
import type { SelectHost } from "./select-host.ts";
import { action, deferNow, type RoutingEnv } from "./types.ts";

const SEPARATOR = pythonRegex(String.raw`[ ,|]`);

/** `_thread_id`: up to 200 printable characters with no space, comma or bar. */
const threadId = (id: string): boolean =>
  id !== "" &&
  Array.from(id).length <= 200 &&
  !SEPARATOR.test(id) &&
  printableAnswer(id, false) !== false;

/** Whether every Python this engine supports prints `id`; it prints no byte that is not UTF-8. */
const settled = (id: string): boolean =>
  printableAnswer(id, false) === true && !id.includes("\ufffd");

function validTarget(raw: string, thread: string): string | undefined {
  if (!threadId(raw) || raw.includes("\ufffd") || raw === thread) return undefined;
  return raw.startsWith("<") && raw.endsWith(">") ? undefined : raw;
}

/**
 * The thread that the only open plan of this one reports to. Python's Unicode version can decide
 * whether an id prints: that is left to Python, unless `asksUser` keeps an answer the engine
 * already gave without reading the plans.
 */
export function stopCoordinator(
  host: Pick<SelectHost, "plansDir" | "queryPlansDir" | "journal">,
  env: RoutingEnv,
  harness: string,
  asksUser: boolean,
): string | undefined {
  const marker =
    harness === "t3" ? "T3CODE_THREAD_ID" : harness === "codex" ? "CODEX_THREAD_ID" : "";
  const thread = strip(env.env[marker] ?? "");
  if (!threadId(thread)) return undefined;
  const folder = host.queryPlansDir ?? host.plansDir;
  const target = namedCoordinator(folder, thread);
  host.journal.addCheck(() => namedCoordinator(folder, thread) === target);
  if (target === undefined || (settled(thread) && settled(target))) return target;
  return asksUser ? undefined : deferNow("coordinator thread needs Python");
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

export type Asking = {
  host: SelectHost;
  env: RoutingEnv;
  harness: string;
  /** Ask the user when only some Pythons accept the coordinator's id. */
  asksUser?: boolean;
};

/** Python sends a question to the coordinator an owned plan names, else to the user. */
export function ask(
  { host, env, harness, asksUser = false }: Asking,
  question: string,
  rest: string,
  user: string,
): string {
  const target = stopCoordinator(host, env, harness, asksUser);
  return action(target === undefined ? user : coordinatorApproval(target, question, rest));
}
