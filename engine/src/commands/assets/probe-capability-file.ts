import { accessSync, closeSync, constants, lstatSync, readSync } from "node:fs";
import { dirname } from "node:path";

import { openSegment } from "../ledger/reader.ts";
import { deferNow, handled, type CommandResult } from "../shared/result.ts";
import { AssetsContentionError } from "./lock.ts";
import { checkProbeAccess } from "./probe-caller.ts";
import { editAssetsTransaction, resolveAssetsTarget } from "./transaction.ts";

const MAX_ASSETS_BYTES = 1024 * 1024;

export function readCapabilityAssets(path: string): Buffer {
  const lock = path + ".lock";
  const lockInfo = lstatSync(lock, { throwIfNoEntry: false });
  if (lockInfo !== undefined && !lockInfo.isFile()) deferNow("assets lock needs Python");
  accessSync(lockInfo === undefined ? dirname(path) : lock, constants.W_OK);
  checkProbeAccess(resolveAssetsTarget(path));

  const segment = openSegment(path, (_kind, reason) => deferNow(reason));
  if (segment === undefined) deferNow("probe needs an existing plain assets file");
  const { fd, stat } = segment;
  try {
    if (stat.size > MAX_ASSETS_BYTES) deferNow("assets are too large for native probe");
    const bytes = Buffer.alloc(stat.size + 1);
    const size = readSync(fd, bytes, 0, bytes.length, null);
    if (size !== stat.size) deferNow("assets changed during the probe");
    return bytes.subarray(0, size);
  } finally {
    closeSync(fd);
  }
}

export type CapabilityPlan = {
  base: Buffer;
  bytes?: Buffer;
  messages: string[];
  count: number;
  durability: boolean;
};

export function commitCapabilityAssets(
  path: string,
  plan: CapabilityPlan,
  argv: readonly string[],
  lines: string[],
): CommandResult {
  if (plan.bytes === undefined && plan.count === 0) return handled(0, lines);
  const rerun = ["orch.py", "probe", ...argv];
  try {
    editAssetsTransaction(
      path,
      ({ bytes }) => {
        if (!bytes.equals(plan.base))
          throw new AssetsContentionError("concurrent-modification", path, rerun);
        return plan.bytes;
      },
      { argv: rerun, durability: plan.durability },
    );
  } catch (error) {
    if (error instanceof AssetsContentionError) return handled(1, [error.actionLine]);
    return handled(1, ["action: check assets access and rerun probe --capabilities"]);
  }
  return handled(0, lines);
}
