import { accessSync, constants, lstatSync, readFileSync } from "node:fs";
import { dirname } from "node:path";

import { isDict, pyJsonLoads } from "../commands/landing/forge/py-json.ts";
import { gatesLockPath } from "../commands/landing/forge/state-files.ts";
import { gateRepoLabel, validEntry } from "../commands/ledger/gate-rows.ts";
import { appendPreflight, LEDGER_LOCK, prepareHostId } from "../commands/ledger/store.ts";
import { resolveGateTarget } from "./launch-gate.ts";
import { readableLaunchLock } from "./launch-lock-state.ts";
import { deferNow, type DispatchEnv } from "./result.ts";

/** Resume shares the gate writer only when its existing gate can be resolved unambiguously. */
export function checkResumeGate(
  specAbs: string,
  env: DispatchEnv,
  explicitLedger: string | undefined,
  repo: () => string | undefined,
): string | null {
  const target = resolveGateTarget(specAbs, env, explicitLedger);
  if (target === undefined) return null;
  const { gatesIndex, realLedger, suffix } = target;
  const reason = "Codex resume gate needs Python";
  let state;
  try {
    // Reject symlinks and special files before reading the index.
    const info = lstatSync(gatesIndex);
    accessSync(dirname(gatesIndex), constants.W_OK | constants.X_OK);
    const lock = gatesLockPath(gatesIndex);
    if (!info.isFile() || info.nlink !== 1 || !readableLaunchLock(lock)) deferNow(reason);
    state = pyJsonLoads(readFileSync(gatesIndex, "utf8"));
  } catch {
    deferNow(reason);
  }
  if (!isDict(state) || !Array.from(state).every(([key, entry]) => validEntry(key, entry)))
    deferNow(reason);
  const matches = Array.from(state).filter(
    ([key]) => key.startsWith("launch:") && key.endsWith(suffix),
  );
  if (matches.length === 0) return null;
  const name = repo();
  const match = matches[0];
  if (
    matches.length !== 1 ||
    name === undefined ||
    match?.[0] !== `launch:${gateRepoLabel(name)}${suffix}`
  )
    deferNow(reason);
  const entry = match[1];
  if (!isDict(entry) || entry.get("inputs") !== null || (entry.get("retry_after") ?? null) !== null)
    deferNow(reason);
  appendPreflight(realLedger);
  try {
    const lock = realLedger + LEDGER_LOCK;
    accessSync(dirname(lock), constants.W_OK | constants.X_OK);
    if (!readableLaunchLock(lock)) deferNow(reason);
  } catch {
    deferNow(reason);
  }
  prepareHostId(env.env ?? process.env);
  return match[0];
}
