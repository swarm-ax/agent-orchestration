/**
 * The Slice C commands the native binary carries. The rest (the plan mutations, the ledger writers,
 * `tick`, `retro-check`, `backlog`, `usage` and `operator-turn`) are reached through `slice-c.ts`,
 * which scriptc cannot compile while the `<ledger>.lock` helpers pass a descriptor to `spawnSync`.
 * They stay on the Node source and the Python bridge (the slice router README lists the gaps).
 */
import { runDecide, runItem, runPlanCheck } from "../commands-plans/entry.ts";
import { runBoard, runSnapshot } from "../commands/board/read-entry.ts";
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
  "snapshot",
  "check",
];

const HANDLERS: Record<string, Handler> = {
  item: runItem,
  decide: runDecide,
  "plan-check": runPlanCheck,
  board: runBoard,
  snapshot: runSnapshot,
  check: (argv, scope) => runCheck(argv, { cwd: scope.cwd, env: scope.env }),
};

export const dispatchSliceCNative = (
  command: string,
  argv: readonly string[],
  ctx: SliceCContext,
): SliceCResult => dispatchWith(HANDLERS, command, argv, ctx);
