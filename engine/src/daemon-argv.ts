import { isAbsolute, resolve } from "node:path";

import { record } from "./contracts.ts";

// Flags whose values are always caller-cwd-relative filesystem paths.
const alwaysPathFlags = new Set([
  "--assets",
  "--attestation",
  "--catalog",
  "--check-brief",
  "--forge-state",
  "--from-report",
  "--input",
  "--issue-body",
  "--ledger",
  "--out",
  "--plans-dir",
  "--publish",
  "--receipt",
  "--repo-dir",
  "--sessions",
  "--snapshot",
  "--spec",
  "--state-db",
  "--write-receipt",
]);

// Commands where --repo is a checkout directory (not a repository name/alias).
const repoDirCommands = new Set([
  "board",
  "decide",
  "failure",
  "item",
  "land-check",
  "plan",
  "policy",
  "prod-check",
  "rebalance",
  "report",
  "schedule-codex",
  "scope",
  "snapshot",
  "tick",
  "usage",
  "worktrees",
]);

// Commands where --report is a file path (in review-round it is a URL).
const reportFileCommands = new Set(["handback"]);

export function validCwd(value: unknown): value is string {
  return (
    typeof value === "string" && value.length > 0 && isAbsolute(value) && !value.includes("\0")
  );
}

function isPathFlag(command: string, flag: string, boardJson: boolean): boolean {
  if (alwaysPathFlags.has(flag)) return true;
  if (flag === "--repo") return repoDirCommands.has(command) && !boardJson;
  if (flag === "--report") return reportFileCommands.has(command);
  return false;
}

function resolveArgPath(cwd: string, value: string): string {
  if (
    value === "" ||
    value === "-" ||
    value.startsWith("~") ||
    value.startsWith("//") ||
    value.includes("://") ||
    isAbsolute(value)
  )
    return value;
  // Preserve ".." segments so Python's symlink-aware checkout checks see the real traversal.
  if (value.split("/").includes("..")) return (cwd.endsWith("/") ? cwd : cwd + "/") + value;
  return resolve(cwd, value);
}

function hasJsonFlag(argv: unknown[]): boolean {
  for (const arg of argv) {
    if (arg === "--") break;
    if (arg === "--json") return true;
  }
  return false;
}

function rewriteArgv(command: string, argv: unknown[], cwd: string): unknown[] | undefined {
  const boardJson = command === "board" && hasJsonFlag(argv);
  let next: unknown[] | undefined;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--") break;
    if (typeof arg !== "string" || !arg.startsWith("--")) continue;
    const eq = arg.indexOf("=");
    if (eq >= 0) {
      const flag = arg.slice(0, eq);
      if (!isPathFlag(command, flag, boardJson)) continue;
      const raw = arg.slice(eq + 1);
      const resolved = resolveArgPath(cwd, raw);
      if (resolved !== raw) {
        next ??= argv.slice();
        next[i] = flag + "=" + resolved;
      }
      continue;
    }
    if (!isPathFlag(command, arg, boardJson) || i + 1 >= argv.length) continue;
    const raw = argv[i + 1];
    if (typeof raw !== "string") continue;
    const resolved = resolveArgPath(cwd, raw);
    if (resolved !== raw) {
      next ??= argv.slice();
      next[i + 1] = resolved;
    }
    i++;
  }
  return next;
}

function rewriteItem(
  item: unknown,
  socketCwd: string | undefined,
  daemonCwd: string,
): { value: unknown; changed: boolean; error?: string } {
  if (!record(item)) return { value: item, changed: false };
  const rawCwd = item.cwd;
  if (rawCwd !== undefined && !validCwd(rawCwd)) {
    return {
      value: item,
      changed: false,
      error: JSON.stringify({
        jsonrpc: "2.0",
        id: item.id ?? null,
        error: { code: -32602, message: "Invalid cwd" },
      }),
    };
  }
  const cwd = rawCwd ?? socketCwd;
  if (cwd === undefined || cwd === daemonCwd) return { value: item, changed: false };
  const params = item.params;
  if (!record(params) || typeof params.command !== "string" || !Array.isArray(params.argv))
    return { value: item, changed: false };
  const argv = rewriteArgv(params.command, params.argv, cwd);
  if (argv === undefined) return { value: item, changed: false };
  return { value: { ...item, params: { ...params, argv } }, changed: true };
}

export function canonicalizeLine(
  line: string,
  parsed: unknown,
  socketCwd: string | undefined,
  daemonCwd: string,
): { line: string; error?: string } {
  if (Array.isArray(parsed)) {
    let changed = false;
    const items: unknown[] = [];
    for (const item of parsed) {
      const result = rewriteItem(item, socketCwd, daemonCwd);
      if (result.error !== undefined) return { line, error: result.error };
      if (result.changed) changed = true;
      items.push(result.value);
    }
    return { line: changed ? JSON.stringify(items) : line };
  }
  const result = rewriteItem(parsed, socketCwd, daemonCwd);
  if (result.error !== undefined) return { line, error: result.error };
  return { line: result.changed ? JSON.stringify(result.value) : line };
}
