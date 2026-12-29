/**
 * Slice C dispatcher: one entry point over the ported plan, ledger, board, retro and ops commands.
 * It asks the router first and never runs a TypeScript handler for a command routed to the Python
 * bridge. Every refusal to decide (unresolved environment, unknown command, a throwing handler, a
 * handler that defers) is a `defer`, so the caller runs the Python oracle; nothing is guessed.
 *
 * Exactly one handler runs per call and its result is returned as it is: a `handled` result with
 * exit code 1 after a write is final, never retried or turned into a `defer`. The handlers already
 * chain their own read-first and mutating halves (`commands/plans` and `commands/ledger` call
 * `commands-plans` and `commands-ledger` first, `commands/retro` runs `commands-retro` and then
 * decides `retro-check --upstream`), so nothing is chained here. What each command
 * decides, per subcommand and flag, is the "Slice C coverage" table in README.md.
 */
import { readFileSync } from "node:fs";

import { runPlanCheck } from "../commands-plans/entry.ts";
import { runBoard, runSnapshot, runTick } from "../commands/board/entry.ts";
import { runLedgerMutation } from "../commands/ledger/entry.ts";
import {
  runPlansDecide,
  runPlansItem,
  runPlansPause,
  runPlansReopen,
  runPlansResume,
} from "../commands/plans/entry.ts";
import { runRetroUpstream } from "../commands/retro/entry.ts";
import { pythonRegex } from "../parity/regex.ts";
import { SkillDirError, skillFile } from "../skill-dir.ts";
import {
  defer,
  dispatchWith,
  SLICE_C_COMMANDS,
  type Handler,
  type SliceCCommand,
  type SliceCContext,
  type SliceCResult,
} from "./slice-c-base.ts";
import {
  followups,
  landCheck,
  probe,
  runExhaust,
  runFailureCommand,
  ops,
  runProdCheck,
  runWorktrees,
  status,
} from "./slice-c-ops.ts";

export { SLICE_C_COMMANDS, type SliceCCommand };

/** Is `command` one of the Slice C commands? (Compares each name: a tuple has no native `Set` form.) */
export function isSliceC(command: string): boolean {
  for (const name of SLICE_C_COMMANDS) if (name === command) return true;
  return false;
}

export type { SliceCContext, SliceCResult } from "./slice-c-base.ts";
const VERSION = pythonRegex(String.raw`^ {2}version: *"([0-9]+\.[0-9]+\.[0-9]+)"\s*\Z`);

/** `installed_skill_version`: the `version` line of the SKILL.md front matter, if it can be read. */
function installedVersion(env: Readonly<Record<string, string | undefined>>): string | undefined {
  const skillMd = skillFile("SKILL.md", env);
  try {
    const [first, ...lines] = readFileSync(skillMd, "utf8").split("\n");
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

const versionOrError = (
  scope: Parameters<Handler>[1],
  ctx: Parameters<Handler>[2],
): { ok: true; value: string | undefined } | { ok: false; result: SliceCResult } => {
  if (ctx.skillVersion !== undefined) return { ok: true, value: ctx.skillVersion };
  try {
    return { ok: true, value: installedVersion(scope.env) };
  } catch (e) {
    if (e instanceof SkillDirError) {
      return {
        ok: false,
        result: { status: "handled", exitCode: 1, stdout: `action: ${e.message}\n`, stderr: "" },
      };
    }
    throw e;
  }
};

const ledger =
  (command: string): Handler =>
  (argv, scope, ctx) => {
    const version = versionOrError(scope, ctx);
    if (!version.ok) return version.result;
    const skillVersion = version.value;
    if (skillVersion === undefined) return defer("skill version unknown");
    const options = {
      cwd: scope.cwd,
      assetsPath: scope.assetsPath,
      env: scope.env,
      skillVersion,
    };
    if (command === "exhaust") return runExhaust(argv, options);
    if (command === "failure") return runFailureCommand(argv, options);
    return runLedgerMutation(command, argv, options);
  };
const retro =
  (command: string): Handler =>
  (argv, scope, ctx) => {
    const version = versionOrError(scope, ctx);
    if (!version.ok) return version.result;
    return runRetroUpstream(command, argv, {
      cwd: scope.cwd,
      assetsPath: scope.assetsPath,
      env: scope.env,
      skillVersion: version.value,
    });
  };

const HANDLERS: Record<SliceCCommand, Handler> = {
  plan: runPlansReopen,
  item: runPlansItem,
  decide: runPlansDecide,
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
  "prod-check": runProdCheck,
  status,
  exhaust: ledger("exhaust"),
  failure: ledger("failure"),
  followups,
  probe,
  worktrees: runWorktrees,
  "land-check": landCheck,
};

export const dispatchSliceC = (
  command: string,
  argv: readonly string[],
  ctx: SliceCContext,
): SliceCResult => dispatchWith(HANDLERS, command, argv, ctx);
