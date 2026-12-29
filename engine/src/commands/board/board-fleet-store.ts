import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { isAbsolute, join, relative, resolve } from "node:path";
import { buildFleetDigest, decodeFleetCursor, type CursorState } from "./board-fleet.ts";

/** Cursor files are private immutable snapshots and must stay outside the checkout. */
export function fleetCursorDirectory(stateRoot: string, checkout: string, override?: string): string {
  const directory = resolve(override ?? join(stateRoot, "board-fleet"));
  const rel = relative(resolve(checkout), directory);
  if (rel === "" || (!rel.startsWith(".." + "/") && rel !== ".." && !isAbsolute(rel)))
    throw new Error("cursor directory is inside the checkout; choose a directory outside Git");
  return directory;
}

export function loadFleetCursor(directory: string, token: string, scope: string): CursorState | undefined {
  if (!/^f1-[a-f0-9]{64}$/.test(token)) return undefined;
  try {
    const data: unknown = JSON.parse(readFileSync(join(directory, token + ".json"), "utf8"));
    if (typeof data !== "object" || data === null || Array.isArray(data)) return undefined;
    const state = data as CursorState;
    if (typeof state.scope !== "string" || !Number.isSafeInteger(state.healthy) || state.healthy < 0 ||
        !Array.isArray(state.seen) || !state.seen.every((item) => typeof item === "string" && /^[a-f0-9]{64}$/.test(item))) return undefined;
    return decodeFleetCursor(token, scope, new Map([[token, state]]));
  } catch { return undefined; }
}

export function saveFleetCursor(directory: string, token: string, state: CursorState): void {
  if (decodeFleetCursor(token, state.scope, new Map([[token, state]])) === undefined) throw new Error("invalid cursor snapshot");
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const temporary = join(directory, `.${randomUUID()}.tmp`);
  try {
    writeFileSync(temporary, JSON.stringify(state), { mode: 0o600, flag: "wx" });
    renameSync(temporary, join(directory, token + ".json"));
  } finally {
    try { unlinkSync(temporary); } catch { /* Already renamed. */ }
  }
}

export function storedFleetDigest(
  plans: readonly import("./board-plans.ts").Plan[],
  alerts: readonly { plan: string; item: string; classification: string }[],
  scope: string,
  directory: string,
  since?: string,
) {
  const previous = since === undefined ? undefined : loadFleetCursor(directory, since, scope);
  const store = previous === undefined || since === undefined ? new Map<string, CursorState>() : new Map([[since, previous]]);
  const result = buildFleetDigest(plans, alerts, scope, store, since);
  saveFleetCursor(directory, result.cursor, result.state);
  return result;
}
