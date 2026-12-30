import { closeSync, lstatSync, mkdirSync, openSync, readFileSync, unlinkSync } from "node:fs";
import { dirname, join } from "node:path";

import { pythonRegex } from "../parity/regex.ts";
import { outsideGit, writePrivate } from "./projector.ts";

type State = {
  conversationKey: string;
  state: "preparing" | "sealed" | "loaded" | "aborted";
  sealedByEpoch: string;
  loadedByEpoch: string | null;
  handoffPath: string;
  updatedAt: number;
};
export type GuardResult = {
  decision: "allow" | "advisory" | "warn" | "hold";
  exitCode: 0 | 2;
  message?: string;
};
const allow: GuardResult = { decision: "allow", exitCode: 0 };
export function guardPath(root: string, key: string): string {
  if (!pythonRegex("^[a-zA-Z0-9_-]+$").test(key))
    throw new Error(
      "Invalid owner-stream key.\naction: Use only letters, digits, underscores and hyphens.",
    );
  return join(root, "owner-stream", `${key}.state.json`);
}
function privateRead(path: string): string {
  outsideGit(path);
  const stat = lstatSync(path);
  if (!stat.isFile() || (stat.mode & 0o7777) !== 0o600)
    throw new Error(
      `Invalid private file: ${path}.\naction: Restore a regular file with mode 0600 outside Git.`,
    );
  return readFileSync(path, "utf8");
}
export function withScopeLock<T>(root: string, key: string, write: () => T): T {
  const dir = dirname(guardPath(root, key));
  const path = join(dir, `${key}.lock`);
  outsideGit(path);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  outsideGit(path);
  let fd: number;
  try {
    fd = openSync(path, "wx", 0o600);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    throw new Error(
      `Owner-stream scope is locked: ${path}.\naction: Retry after the writer finishes. If it exited, remove the stale lock and retry.`,
    );
  }
  try {
    return write();
  } finally {
    try {
      closeSync(fd);
    } finally {
      unlinkSync(path);
    }
  }
}
function readState(root: string, key: string): State | undefined {
  const path = guardPath(root, key);
  let text: string;
  try {
    text = privateRead(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  let state: Partial<State> | null;
  try {
    state = JSON.parse(text) as Partial<State> | null;
  } catch {
    throw new Error(
      `INVALID_JSON: ${path}\naction: Restore the last valid private state before retrying.`,
    );
  }
  if (
    state?.conversationKey !== key ||
    !["preparing", "sealed", "loaded", "aborted"].includes(state.state ?? "") ||
    typeof state.sealedByEpoch !== "string" ||
    (state.loadedByEpoch !== null && typeof state.loadedByEpoch !== "string") ||
    typeof state.handoffPath !== "string" ||
    !Number.isFinite(state.updatedAt)
  ) {
    throw new Error(
      `INVALID_STATE: ${path}\naction: Restore the last valid private state before retrying.`,
    );
  }
  return {
    conversationKey: key,
    state: state.state as State["state"],
    sealedByEpoch: state.sealedByEpoch,
    loadedByEpoch: state.loadedByEpoch,
    handoffPath: state.handoffPath,
    updatedAt: state.updatedAt as number,
  };
}
function save(root: string, key: string, state: State): void {
  writePrivate(guardPath(root, key), JSON.stringify(state) + "\n");
}
export function sealGuard(
  root: string,
  key: string,
  epoch: string,
  handoffPath: string,
  nowMs: number,
  handoff?: string,
): void {
  withScopeLock(root, key, () => {
    const state = readState(root, key);
    if (state?.state === "sealed" && state.sealedByEpoch !== epoch)
      throw new Error(
        `Owner-stream handoff is already sealed.\naction: Run ${loadCommand(root, key, epoch)} before rendering a new handoff.`,
      );
    if (handoff !== undefined) writePrivate(handoffPath, handoff);
    save(root, key, {
      conversationKey: key,
      state: "sealed",
      sealedByEpoch: epoch,
      loadedByEpoch: null,
      handoffPath,
      updatedAt: nowMs,
    });
  });
}
function loadCommand(root: string, key: string, epoch: string): string {
  const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
  return `orch owner-stream load --conversation ${quote(key)} --epoch ${quote(epoch)} --state-root ${quote(root)}`;
}
type GuardOptions = { isSubagent?: boolean; isMutation?: boolean; nowMs?: number };

export function evaluateGuard(
  root: string,
  key: string,
  epoch: string,
  actionName: string,
  opts: GuardOptions = {},
): GuardResult {
  if (opts.isSubagent === true) return allow;
  const evaluate = () => decideGuard(root, key, epoch, actionName, opts);
  return opts.isMutation === true ? withScopeLock(root, key, evaluate) : evaluate();
}
function decideGuard(
  root: string,
  key: string,
  epoch: string,
  actionName: string,
  opts: GuardOptions,
): GuardResult {
  const state = readState(root, key);
  if (state?.state !== "sealed") return allow;
  if (state.sealedByEpoch === epoch) {
    if (opts.isMutation === true)
      save(root, key, { ...state, state: "aborted", updatedAt: opts.nowMs ?? Date.now() });
    return {
      decision: "advisory",
      exitCode: 0,
      message:
        "advisory: Refresh was interrupted.\naction: retry freshContext or run owner-stream abort",
    };
  }
  const command = loadCommand(root, key, epoch);
  const normalized = actionName.trim().replaceAll(pythonRegex("\\s+", "g"), " ").toLowerCase();
  const hold = pythonRegex(
    "^(?:land-check|prod-check|launch|worktrees --retire|resume|decide|git push|gh pr merge|pull_request_merge|t3_thread_send)(?: |$)",
  ).test(normalized);
  return {
    decision: hold ? "hold" : "warn",
    exitCode: hold ? 2 : 0,
    message: `${hold ? "hold" : "warning"}: Owner-stream handoff has not been loaded.\naction: run ${command}`,
  };
}
export function loadGuard(root: string, key: string, epoch: string, nowMs: number): string {
  return withScopeLock(root, key, () => {
    const state = readState(root, key);
    if (state?.state !== "sealed")
      throw new Error(
        "No sealed handoff for a fresh epoch.\naction: render a new handoff and load it in the fresh context.",
      );
    if (state.sealedByEpoch === epoch)
      throw new Error(
        "Cannot load in the sealing epoch.\naction: retry freshContext or run owner-stream abort.",
      );
    const text = privateRead(state.handoffPath);
    save(root, key, { ...state, state: "loaded", loadedByEpoch: epoch, updatedAt: nowMs });
    return text;
  });
}
export function abortGuard(root: string, key: string, _epoch: string, nowMs: number): void {
  withScopeLock(root, key, () => {
    const state = readState(root, key);
    if (state?.state !== "sealed")
      throw new Error(
        "No sealed handoff to abort.\naction: render a new handoff if one is needed.",
      );
    save(root, key, { ...state, state: "aborted", updatedAt: nowMs });
  });
}
