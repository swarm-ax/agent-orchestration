import { existsSync, lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";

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
function readState(root: string, key: string): State | undefined {
  const path = guardPath(root, key);
  if (!existsSync(path)) return undefined;
  return JSON.parse(privateRead(path)) as State;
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
): void {
  save(root, key, {
    conversationKey: key,
    state: "sealed",
    sealedByEpoch: epoch,
    loadedByEpoch: null,
    handoffPath,
    updatedAt: nowMs,
  });
}
export function evaluateGuard(
  root: string,
  key: string,
  epoch: string,
  actionName: string,
  opts: { isSubagent?: boolean; isMutation?: boolean; nowMs?: number } = {},
): GuardResult {
  if (opts.isSubagent === true) return allow;
  const state = readState(root, key);
  if (!state || state.conversationKey !== key || state.state !== "sealed") return allow;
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
  const command = `node engine/src/owner-stream/entry.ts load --scope '${key}' --epoch '${epoch.replaceAll("'", "'\\''")}' --state-root '${root.replaceAll("'", "'\\''")}'`;
  const hold = pythonRegex(
    "^(?:land-check|prod-check|launch|worktrees --retire|resume|decide|git push|gh pr merge|pull_request_merge|t3_thread_send)$",
  ).test(actionName);
  return {
    decision: hold ? "hold" : "warn",
    exitCode: hold ? 2 : 0,
    message: `${hold ? "hold" : "warning"}: Owner-stream handoff has not been loaded.\naction: run ${command}`,
  };
}
export function loadGuard(root: string, key: string, epoch: string, nowMs: number): string {
  const state = readState(root, key);
  if (!state || state.conversationKey !== key || state.state !== "sealed")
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
}
export function abortGuard(root: string, key: string, _epoch: string, nowMs: number): void {
  const state = readState(root, key);
  if (!state || state.conversationKey !== key || state.state !== "sealed")
    throw new Error("No sealed handoff to abort.\naction: render a new handoff if one is needed.");
  save(root, key, { ...state, state: "aborted", updatedAt: nowMs });
}
