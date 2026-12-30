import { noteHandlerError } from "../commands/shared/handler-error.ts";
import { SelectionRefusal } from "../commands/shared/result.ts";
import { routeCommand, type Env } from "./router.ts";
/**
 * What every Slice C dispatcher shares: the result and context types, the resolved scope, and the
 * dispatch itself over a table of handlers. `slice-c.ts` holds the full table; `slice-c-native.ts`
 * re-exports it for the native binary.
 */
import { SLICE_C_COMMANDS, type SliceCCommand } from "./slice-commands.ts";
import { resolveEnv, type SliceAContext, type SliceAEnv } from "./slice-env.ts";

export { SLICE_C_COMMANDS, type SliceCCommand };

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
export type Handler = (argv: readonly string[], scope: Scope, ctx: SliceCContext) => SliceCResult;

export const defer = (reason: string): SliceCResult => ({ status: "defer", reason });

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
export function dispatchWith(
  handlers: Readonly<Record<string, Handler>>,
  command: string,
  argv: readonly string[],
  ctx: SliceCContext,
): SliceCResult {
  const route = routeCommand(command, ctx.route);
  if (route.runtime !== "native" && route.runtime !== "node") return defer(route.reason);
  const handler = Object.hasOwn(handlers, command) ? handlers[command] : undefined;
  if (handler === undefined) return defer("not a Slice C command");
  try {
    const scope = scopeOf(command, ctx);
    if (typeof scope === "string") return defer(scope);
    return handler(argv, scope, ctx);
  } catch (error) {
    if (error instanceof SelectionRefusal) return error.result;
    noteHandlerError(error);
    return defer(`handler failed: ${error instanceof Error ? error.message : String(error)}`);
  }
}
