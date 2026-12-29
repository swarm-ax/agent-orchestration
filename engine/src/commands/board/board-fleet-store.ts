import { closeSync, constants, fstatSync, mkdirSync, openSync, readSync, realpathSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { Plan } from "./board-plans.ts";
import { buildFleetDigest, decodeFleetCursor, type CursorState } from "./board-fleet.ts";

function realLocation(path: string): string {
  try { return realpathSync(path); } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    const parent = dirname(path);
    if (parent === path) throw error;
    return join(realLocation(parent), relative(parent, path));
  }
}

/** Cursor files are private immutable snapshots and must stay outside the checkout. */
export function fleetCursorDirectory(stateRoot: string, checkout: string, override?: string): string {
  const directory = resolve(override ?? join(stateRoot, "board-fleet"));
  const rel = relative(realLocation(resolve(checkout)), realLocation(directory));
  if (rel === "" || (!rel.startsWith(".." + sep) && rel !== ".." && !isAbsolute(rel)))
    throw new Error("cursor directory is inside the checkout; action: choose a directory outside Git");
  return directory;
}

export function loadFleetCursor(directory: string, token: string, scope: string): CursorState | undefined {
  if (!/^f1-[a-f0-9]{64}$/.test(token)) return undefined;
  let fd: number | undefined;
  try {
    fd = openSync(join(directory, token + ".json"), constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > 1024 * 1024) throw new Error("invalid cursor file");
    const bytes = Buffer.alloc(1024 * 1024 + 1);
    let used = 0;
    while (used < bytes.length) {
      const count = readSync(fd, bytes, used, bytes.length - used, null);
      if (count === 0) break;
      used += count;
    }
    if (used > 1024 * 1024) throw new Error("invalid cursor file");
    const data: unknown = JSON.parse(bytes.subarray(0, used).toString("utf8"));
    if (typeof data !== "object" || data === null || Array.isArray(data)) throw new Error("invalid cursor");
    const state = data as CursorState;
    if (typeof state.scope !== "string" || !Number.isSafeInteger(state.healthy) || state.healthy < 0 ||
        !Array.isArray(state.seen) || !state.seen.every((item) => typeof item === "string" && /^[a-f0-9]{64}$/.test(item))) throw new Error("invalid cursor");
    const decoded = decodeFleetCursor(token, scope, new Map([[token, state]]));
    if (decoded === undefined) throw new Error("stale cursor");
    return decoded;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw new Error("cursor unavailable or corrupt; action: rerun orch board --fleet without --since");
  } finally { if (fd !== undefined) closeSync(fd); }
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
  plans: readonly Plan[],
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
