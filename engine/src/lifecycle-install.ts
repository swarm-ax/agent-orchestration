import {
  chmodSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";

import { record } from "./contracts.ts";
import { isHooksEnabled } from "./lifecycle-events.ts";
import { unifiedDiff } from "./lifecycle-install-diff.ts";
import { controlChars } from "./lifecycle-sanitize.ts";

// Hook-config installers for the lifecycle receiver (W2-17). `planHookInstall` only reads and
// returns the exact diff; `applyHookInstall` is the separate explicit write. Entries carry
// MARKER, so re-running updates them in place instead of adding duplicates.

type HookHarness = "claude" | "codex";

export type HookInstallOptions = {
  harness: HookHarness;
  root?: string;
  configPath?: string;
  engineDir?: string;
  cacheDir?: string;
  events?: readonly string[];
  timeoutSec?: number;
  env?: NodeJS.ProcessEnv;
};

type HookInstallPlan = {
  status: "changed" | "unchanged" | "conflict" | "disabled";
  path: string;
  diff: string;
  reason: string | null;
  next: string | null;
};

const MARKER = "ao-lifecycle-hook";
const DEFAULT_TIMEOUT_SEC = 10;
const EVENTS = ["SessionStart", "SessionEnd", "Stop", "SubagentStop", "PreCompact", "PostCompact"];
// Default event set per harness; override with `events`.
const DEFAULT_EVENTS: Record<HookHarness, readonly string[]> = {
  claude: [...EVENTS, "PostToolUseFailure"],
  codex: EVENTS,
};
const CONFIG_FILES = { claude: ".claude/settings.json", codex: ".codex/config.toml" };

type Edit = { ok: true; next: string; changed: boolean } | { ok: false; reason: string };

function shQuote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

// `<cache>`: AO_BIN_CACHE_DIR, else the platform cache dir + /agent-orchestration/bin.
function defaultCacheDir(env: NodeJS.ProcessEnv): string {
  const override = env.AO_BIN_CACHE_DIR;
  if (override !== undefined && override !== "") return override;
  const home = env.HOME ?? homedir();
  const xdg = env.XDG_CACHE_HOME;
  let base = join(home, ".cache");
  if (xdg !== undefined && xdg !== "") base = xdg;
  else if (process.platform === "darwin") base = join(home, "Library", "Caches");
  return join(base, "agent-orchestration", "bin");
}

// Runs the native `<cache>/current/orch` when present, else the engine's pinned Node (then
// `node` on PATH) on the TypeScript receiver; never through a package-manager wrapper. Output
// is discarded and the exit forced to 0, so a receiver failure never blocks the session.
function hookCommand(harness: HookHarness, engineDir: string, cacheDir: string): string {
  const native = join(cacheDir, "current", "orch");
  const node = join(engineDir, "node_modules", ".bin", "node");
  const cli = join(engineDir, "src", "lifecycle-hook-cli.ts");
  return [
    `: ${MARKER}`,
    `[ "\${AO_HOOKS:-1}" != 0 ] || exit 0`,
    `b=${shQuote(native)}`,
    `if [ -x "$b" ]; then "$b" hook lifecycle --harness ${harness} >/dev/null 2>&1; exit 0; fi`,
    `n=${shQuote(node)}`,
    `[ -x "$n" ] || n=$(command -v node) || exit 0`,
    `"$n" ${shQuote(cli)} --harness ${harness} >/dev/null 2>&1`,
    "exit 0",
  ].join("; ");
}

// Rewrites every managed (MARKER-carrying) entry in one event's matcher groups.
function updateManaged(groups: unknown[], command: string, timeout: number) {
  let found = false;
  let changed = false;
  for (const group of groups) {
    const entries: unknown = record(group) ? group.hooks : undefined;
    if (!Array.isArray(entries)) continue;
    for (const entry of entries) {
      if (!record(entry) || typeof entry.command !== "string") continue;
      if (!entry.command.includes(MARKER)) continue;
      found = true;
      if (entry.command === command && entry.timeout === timeout) continue;
      entry.command = command;
      entry.timeout = timeout;
      changed = true;
    }
  }
  return { found, changed };
}

function editClaude(
  text: string,
  command: string,
  events: readonly string[],
  timeout: number,
): Edit {
  let doc: unknown = {};
  try {
    if (text.trim() !== "") doc = JSON.parse(text);
  } catch {
    return { ok: false, reason: "settings file is not valid JSON" };
  }
  if (!record(doc)) return { ok: false, reason: "settings root is not an object" };
  const hooks = doc.hooks ?? {};
  if (!record(hooks)) return { ok: false, reason: "`hooks` is not an object" };
  let changed = false;
  for (const event of events) {
    const groups = hooks[event] ?? [];
    if (!Array.isArray(groups)) return { ok: false, reason: `\`hooks.${event}\` is not an array` };
    const managed = updateManaged(groups, command, timeout);
    changed ||= managed.changed;
    if (!managed.found) {
      groups.push({ hooks: [{ type: "command", command, timeout }] });
      hooks[event] = groups;
      changed = true;
    }
  }
  if (!changed) return { ok: true, next: text, changed: false };
  doc.hooks = hooks;
  const indent = text.includes('\n\t"') ? "\t" : 2;
  return { ok: true, next: JSON.stringify(doc, null, indent) + "\n", changed: true };
}

function tomlKeyConflict(table: string, line: string, events: ReadonlySet<string>): boolean {
  const eq = line.indexOf("=");
  if (eq === -1 || line.startsWith("#")) return false;
  const key = [table, line.slice(0, eq).trim()].filter((part) => part !== "").join(".");
  if (key === "hooks") return true;
  // Keys inside `[[hooks.<Event>...]]` arrays are ours to extend; from the root or `[hooks]`
  // a dotted key reaching `hooks.<Event>` redefines the array we append to.
  const parts = key.split(".");
  const outside = table === "" || table === "hooks";
  return outside && parts.length >= 2 && parts[0] === "hooks" && events.has(parts[1] ?? "");
}

// The table a header opens, or null when it makes a managed event (or its subtable) a single table.
function tomlTable(line: string, wanted: ReadonlySet<string>): string | null {
  const table = (line.replaceAll("[", "").split("]")[0] ?? "").trim();
  const owner = table.slice("hooks.".length).split(".")[0] ?? "";
  const single = !line.startsWith("[[");
  return single && table.startsWith("hooks.") && wanted.has(owner) ? null : table;
}

function editCodex(
  text: string,
  command: string,
  events: readonly string[],
  timeout: number,
): Edit {
  const wanted = new Set(events);
  const commandLine = `command = ${JSON.stringify(command)}`;
  const timeoutLine = `timeout = ${timeout}`;
  const lines = text.split("\n");
  let block = 0;
  let managedBlock = -1;
  const present = new Set<string>();
  let table = "";
  let changed = false;
  for (const [index, raw] of lines.entries()) {
    const line = raw.trim();
    if (line.startsWith("[")) {
      block += 1;
      const opened = tomlTable(line, wanted);
      if (opened === null) return { ok: false, reason: `\`${line}\` must be an array of tables` };
      table = opened;
      continue;
    }
    if (tomlKeyConflict(table, line, wanted)) {
      return { ok: false, reason: "inline `hooks` definition; edit it by hand" };
    }
    const event = table.startsWith("hooks.") ? table.slice(6, -".hooks".length) : "";
    if (!table.endsWith(".hooks") || !wanted.has(event)) continue;
    const isCommand = line.startsWith("command") && line.includes(MARKER);
    if (isCommand) present.add(event);
    if (isCommand) managedBlock = block;
    const isTimeout = line.startsWith("timeout") && managedBlock === block;
    const wantedLine = isCommand ? commandLine : isTimeout ? timeoutLine : line;
    if (wantedLine !== line) {
      lines[index] = wantedLine;
      changed = true;
    }
  }
  const header = `# agent-orchestration lifecycle hook (${MARKER}); delete this block to uninstall`;
  const body = `type = "command"\n${commandLine}\n${timeoutLine}\n`;
  const blocks = events
    .filter((event) => !present.has(event))
    .map((event) => `${header}\n[[hooks.${event}]]\n\n[[hooks.${event}.hooks]]\n${body}`);
  let next = lines.join("\n");
  if (blocks.length === 0) return { ok: true, next, changed };
  if (next !== "") next += next.endsWith("\n") ? "\n" : "\n\n";
  return { ok: true, next: next + blocks.join("\n"), changed: true };
}

function resolveTarget(options: HookInstallOptions) {
  const env = options.env ?? process.env;
  const root = resolve(options.root ?? process.cwd());
  const path = resolve(root, options.configPath ?? CONFIG_FILES[options.harness]);
  const engineDir = resolve(options.engineDir ?? join(import.meta.dirname, ".."));
  const cacheDir = resolve(options.cacheDir ?? defaultCacheDir(env));
  const shown = relative(root, path);
  const display = shown.startsWith("..") || isAbsolute(shown) ? path : shown;
  return { env, path, display, engineDir, cacheDir };
}

export function planHookInstall(options: HookInstallOptions): HookInstallPlan {
  const target = resolveTarget(options);
  const base = { path: target.path, diff: "", next: null };
  const conflict = (reason: string): HookInstallPlan => ({ ...base, status: "conflict", reason });
  if (controlChars.test(target.engineDir) || controlChars.test(target.cacheDir)) {
    return conflict("engine or cache path contains control characters");
  }
  const events = options.events ?? DEFAULT_EVENTS[options.harness];
  const timeout = options.timeoutSec ?? DEFAULT_TIMEOUT_SEC;
  if (!Number.isSafeInteger(timeout) || timeout <= 0) return conflict("timeout must be positive");
  let before: string | null = null;
  try {
    before = readFileSync(target.path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") return conflict("unreadable config");
  }
  const command = hookCommand(options.harness, target.engineDir, target.cacheDir);
  const editor = options.harness === "claude" ? editClaude : editCodex;
  const edit = editor(before ?? "", command, events, timeout);
  if (!edit.ok) return conflict(edit.reason);
  if (!edit.changed) return { ...base, status: "unchanged", reason: null };
  const diff = unifiedDiff(target.display, before, edit.next);
  return { ...base, status: "changed", diff, reason: null, next: edit.next };
}

// Explicit write. Re-plans from disk, writes only on change (atomic rename, mode kept, symlink
// followed), and does nothing under the AO_HOOKS=0 kill switch.
export function applyHookInstall(options: HookInstallOptions): HookInstallPlan {
  const plan = planHookInstall(options);
  if (plan.status !== "changed" || plan.next === null) return plan;
  if (!isHooksEnabled(options.env ?? process.env)) {
    return { ...plan, status: "disabled", reason: "hooks disabled via AO_HOOKS=0", next: null };
  }
  let path = plan.path;
  const link = lstatSync(path, { throwIfNoEntry: false });
  const target = statSync(path, { throwIfNoEntry: false });
  if (link?.isSymbolicLink() === true && target === undefined) {
    return { ...plan, status: "conflict", reason: "config path is a broken symlink", next: null };
  }
  if (target === undefined) mkdirSync(dirname(path), { recursive: true });
  else path = realpathSync(path);
  const mode = target === undefined ? undefined : target.mode & 0o7777;
  const temp = `${path}.${process.pid}.tmp`;
  writeFileSync(temp, plan.next, { encoding: "utf8", mode: mode ?? 0o644 });
  if (mode !== undefined) chmodSync(temp, mode);
  renameSync(temp, path);
  return plan;
}
