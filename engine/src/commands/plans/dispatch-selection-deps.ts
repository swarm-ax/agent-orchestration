import { resolve } from "node:path";

import { watchGatesIndex, type TailInvalidates } from "../../commands-dispatch/dispatch-ledger.ts";
import { finalSlot, underWriteLock } from "../../commands-dispatch/verdict-final.ts";
import { precheckNoDispatchHold as precheckDispatchGate } from "../../commands-dispatch/verdict-gate.ts";
import {
  buildDispatchInvalidates,
  checkRetroEntries,
  withDispatchLocks,
} from "../../commands-dispatch/verdict-retro.ts";
import { preference } from "../../core/assets.ts";
import { openAssets } from "../../host/assets.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { cleanRef } from "../../projection/clean-ref.ts";
import { isAbsent } from "../shared/sandbox.ts";
import { isThreadId } from "./item-meta.ts";

export {
  buildDispatchInvalidates,
  checkRetroEntries,
  cleanRef,
  finalSlot,
  isThreadId,
  precheckDispatchGate,
  underWriteLock,
  pythonRegex,
  watchGatesIndex,
  withDispatchLocks,
  type TailInvalidates,
};

export function dispatchVerifyOff(env: Parameters<typeof openAssets>[0]): boolean {
  const path = resolve(env.cwd, env.assetsPath);
  if (isAbsent(path)) return false;
  return preference(openAssets(env).raw, "dispatch.verify") === "off";
}
