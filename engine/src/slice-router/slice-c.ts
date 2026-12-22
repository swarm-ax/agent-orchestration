/**
 * Slice C dispatcher: one entry point over the ported plan, ledger, board, retro and ops commands.
 * It asks the router first and never runs a TypeScript handler for a command routed to the Python
 * bridge. Every refusal to decide (unresolved environment, unknown command, a throwing handler, a
 * handler that defers) is a `defer`, so the caller runs the Python oracle; nothing is guessed.
 *
 * Exactly one handler runs per call and its result is returned as it is: a `handled` result with
 * exit code 1 after a write is final, never retried or turned into a `defer`. The handlers already
 * chain their own read-first and mutating halves (`commands/plans` and `commands/ledger` call
 * `commands-plans` and `commands-ledger` first), so nothing is chained here. What each command
 * decides, per subcommand and flag, is the "Slice C coverage" table in README.md.
 */
import { readFileSync } from "node:fs";

import { runDecide, runItem, runPlanCheck } from "../commands-plans/entry.ts";
import { runRetroCommand } from "../commands-retro/entry.ts";
import { runBoard, runSnapshot, runTick } from "../commands/board/entry.ts";
import { runLedgerMutation } from "../commands/ledger/entry.ts";
import { runOpsCommand } from "../commands/ops/entry.ts";
import { runPlansPause, runPlansReopen, runPlansResume } from "../commands/plans/entry.ts";
import { pythonRegex } from "../parity/regex.ts";
import { routeCommand, type Env } from "./router.ts";
import { resolveEnv, type SliceAContext, type SliceAEnv } from "./slice-a.ts";

export const SLICE_C_COMMANDS = [
  "plan",
  "item",
  "decide",
  "pause",
  "resume",
  "plan-check",
  "log",
  "history",
  "report",
  "ledger-check",
  "handback",
  "digest",
  "board",
  "tick",
  "snapshot",
  "retro-check",
  "backlog",
  "usage",
  "check",
  "operator-turn",
] as const;
export type SliceCCommand = (typeof SLICE_C_COMMANDS)[number];

export type SliceCResult =
  | { status: "handled"; exitCode: number; stdout: string; stderr: string }
  | { status: "defer"; reason: string };

export interface SliceCContext extends SliceAContext {
  /**
   * `metadata.version` of the installed SKILL.md, stamped on ledger rows. Defaults to the
   * checkout's own SKILL.md; the ledger commands defer when it cannot be read.
   */
  skillVersion?: string;
}

/** What the handlers share: the resolved paths, the home directory and the caller's environment. */
type Scope = SliceAEnv & { home: string; env: Env };
type Handler = (argv: readonly string[], scope: Scope, ctx: SliceCContext) => SliceCResult;

const SKILL = new URL("../../../skills/agent-orchestration/SKILL.md", import.meta.url);
const VERSION = pythonRegex(String.raw`^ {2}version: *"([0-9]+\.[0-9]+\.[0-9]+)"\s*\Z`);

/** `installed_skill_version`: the `version` line of the SKILL.md front matter, if it can be read. */
function installedVersion(): string | undefined {
  try {
    const [first, ...lines] = readFileSync(SKILL, "utf8").split("\n");
    if (first?.trim() !== "---") return undefined;
    for (const line of lines) {
      if (line.trim() === "---") break;
      const match = VERSION.exec(line);
      if (match?.[1] !== undefined) return match[1];
    }
  } catch {
    // An unreadable SKILL.md leaves the version unknown; the caller defers.
  }
  return undefined;
}

const defer = (reason: string): SliceCResult => ({ status: "defer", reason });

const ledger =
  (command: string): Handler =>
  (argv, scope, ctx) => {
    const skillVersion = ctx.skillVersion ?? installedVersion();
    return skillVersion === undefined
      ? defer("skill version unknown")
      : runLedgerMutation(command, argv, { ...scope, skillVersion });
  };
const retro =
  (command: string): Handler =>
  (argv, scope) =>
    runRetroCommand(command, argv, scope);
const ops =
  (command: string): Handler =>
  (argv, { cwd, env }) =>
    runOpsCommand(command, argv, { cwd, env });

const HANDLERS: Record<SliceCCommand, Handler> = {
  plan: runPlansReopen,
  item: runItem,
  decide: runDecide,
  pause: runPlansPause,
  resume: runPlansResume,
  "plan-check": runPlanCheck,
  log: ledger("log"),
  history: ledger("history"),
  report: ledger("report"),
  "ledger-check": ledger("ledger-check"),
  handback: ledger("handback"),
  digest: ledger("digest"),
  board: runBoard,
  tick: runTick,
  snapshot: runSnapshot,
  "retro-check": retro("retro-check"),
  backlog: retro("backlog"),
  usage: ops("usage"),
  check: ops("check"),
  "operator-turn": ops("operator-turn"),
};

/** The plan commands read the checkout's policy files (`plan-check` reads no repository). */
const IN_CHECKOUT: ReadonlySet<string> = new Set(["plan", "item", "decide", "pause", "resume"]);

/**
 * The resolved scope, or the `defer` reason when the environment cannot be resolved. `home` is
 * passed as given (empty when unknown): the plan and board handlers defer wherever they would
 * print a path relative to it, and the ops handlers read HOME from the environment themselves.
 */
function scopeOf(command: string, ctx: SliceCContext): Scope | string {
  const paths = resolveEnv(ctx, IN_CHECKOUT.has(command));
  if (typeof paths === "string") return paths;
  const { env } = ctx.route;
  return { ...paths, home: ctx.home ?? env.HOME ?? "", env };
}

/** Runs the TypeScript command when the router chose it; otherwise (or when unsure) defers. */
export function dispatchSliceC(
  command: string,
  argv: readonly string[],
  ctx: SliceCContext,
): SliceCResult {
  const route = routeCommand(command, ctx.route);
  if (route.runtime === "python-bridge") return defer(route.reason);
  if (!Object.hasOwn(HANDLERS, command)) return defer("not a Slice C command");
  try {
    const scope = scopeOf(command, ctx);
    if (typeof scope === "string") return defer(scope);
    return HANDLERS[command as SliceCCommand](argv, scope, ctx);
  } catch (error) {
    return defer(`handler failed: ${error instanceof Error ? error.message : String(error)}`);
  }
}
