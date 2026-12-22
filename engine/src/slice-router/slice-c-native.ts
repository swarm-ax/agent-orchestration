/**
 * The Slice C commands the native binary carries: the ones whose code scriptc compiles. The rest
 * (the plan mutations, the ledger writers, `usage` and `operator-turn`) lock through a numeric descriptor in
 * `spawnSync`, which scriptc cannot lower yet, so they stay on the Node source and the Python
 * bridge (the slice router README lists the gaps).
 */
import { runDecide, runItem, runPlanCheck } from "../commands-plans/entry.ts";
import { runRetroCommand } from "../commands-retro/entry.ts";
import { runBoard, runSnapshot, runTick } from "../commands/board/entry.ts";
import { runCheck } from "../commands/ops/check.ts";
import {
  dispatchWith,
  type Handler,
  type SliceCContext,
  type SliceCResult,
} from "./slice-c-base.ts";

export const SLICE_C_NATIVE_COMMANDS: readonly string[] = [
  "item",
  "decide",
  "plan-check",
  "board",
  "tick",
  "snapshot",
  "retro-check",
  "backlog",
  "check",
];

const retro =
  (command: string): Handler =>
  (argv, scope) =>
    runRetroCommand(command, argv, {
      cwd: scope.cwd,
      assetsPath: scope.assetsPath,
      env: scope.env,
    });

const HANDLERS: Record<string, Handler> = {
  item: runItem,
  decide: runDecide,
  "plan-check": runPlanCheck,
  board: runBoard,
  tick: runTick,
  snapshot: runSnapshot,
  "retro-check": retro("retro-check"),
  backlog: retro("backlog"),
  check: (argv, scope) => runCheck(argv, { cwd: scope.cwd, env: scope.env }),
};

export const dispatchSliceCNative = (
  command: string,
  argv: readonly string[],
  ctx: SliceCContext,
): SliceCResult => dispatchWith(HANDLERS, command, argv, ctx);
