import { spawnSync } from "node:child_process";
import { homedir } from "node:os";
import { join } from "node:path";

// Hook commands the lifecycle installer writes (W2-17). The route setting picks the entry point:
// - `legacy` (default): the engine's pinned Node, then `node` on PATH, runs the TypeScript
//   receiver; the PreToolUse guard runs engine/tooling/guard/run.sh.
// - `native` (opt in with `--route native` or AO_HOOK_ROUTE=native): `<cache>/current/orch hook
//   lifecycle|pre-tool-use`. The installer refuses it while the cached orch lacks the subcommand,
//   and each call re-checks support, so an older orch falls back to the legacy command.
// stdout is discarded (some harnesses inject hook stdout into context); every fallback prints
// one stderr line. Lifecycle hooks always exit 0; only the guard can exit 2 (block).

export const MARKER = "ao-lifecycle-hook";
export const GUARD_EVENT = "PreToolUse";
const FALLBACK_NOTICE = `${MARKER}: native orch lacks this hook; using the legacy command`;
const NO_RECEIVER_NOTICE = `${MARKER}: no Node runtime found; lifecycle event dropped`;

export type HookHarness = "claude" | "codex";
export type HookRoute = "legacy" | "native";

// The PreToolUse matcher per harness: Claude Code has a Monitor tool, Codex only Bash.
export const GUARD_MATCHER: Record<HookHarness, string> = {
  claude: "Bash|Monitor",
  codex: "^Bash$",
};

function shQuote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

// `<cache>`: AO_BIN_CACHE_DIR, else the platform cache dir + /agent-orchestration/bin.
export function defaultCacheDir(env: NodeJS.ProcessEnv): string {
  const override = env.AO_BIN_CACHE_DIR;
  if (override !== undefined && override !== "") return override;
  const suffix = join("agent-orchestration", "bin");
  const xdg = env.XDG_CACHE_HOME;
  if (xdg !== undefined && xdg !== "") return join(xdg, suffix);
  const home = env.HOME ?? homedir();
  if (home === "") throw new Error("HOME is empty; set HOME or AO_BIN_CACHE_DIR");
  const caches = process.platform === "darwin" ? join("Library", "Caches") : ".cache";
  return join(home, caches, suffix);
}

// `--route` wins over AO_HOOK_ROUTE; unset or empty means legacy; anything else is null.
export function resolveRoute(option: string | undefined, env: NodeJS.ProcessEnv): HookRoute | null {
  const value = option ?? env.AO_HOOK_ROUTE ?? "";
  if (value === "" || value === "legacy") return "legacy";
  return value === "native" ? "native" : null;
}

function nativeHook(event: string) {
  return event === GUARD_EVENT
    ? { name: "pre-tool-use", killSwitch: "AO_CMD_GUARD" }
    : { name: "lifecycle", killSwitch: "AO_HOOKS" };
}

// An orch with the subcommand exits 0 under its kill switch before reading anything; one
// without it prints usage and exits 2.
export function nativeSupports(native: string, event: string, env: NodeJS.ProcessEnv): boolean {
  const hook = nativeHook(event);
  const result = spawnSync(native, ["hook", hook.name], {
    env: { ...env, [hook.killSwitch]: "0" },
    stdio: "ignore",
    timeout: 5000,
  });
  return result.status === 0;
}

export function nativeMissingReason(native: string, event: string): string {
  const name = nativeHook(event).name;
  return `${native} lacks \`hook ${name}\`; update the cached orch or install with --route legacy`;
}

type CommandTarget = { harness: HookHarness; engineDir: string; cacheDir: string };

function legacyCommand(event: string, target: CommandTarget): string[] {
  if (event === GUARD_EVENT) {
    return [`exec sh ${shQuote(join(target.engineDir, "tooling", "guard", "run.sh"))}`];
  }
  const node = join(target.engineDir, "node_modules", ".bin", "node");
  const cli = join(target.engineDir, "src", "lifecycle-hook-cli.ts");
  return [
    `n=${shQuote(node)}`,
    `[ -x "$n" ] || n=$(command -v node) || { echo ${shQuote(NO_RECEIVER_NOTICE)} >&2; exit 0; }`,
    `"$n" ${shQuote(cli)} --harness ${target.harness} >/dev/null`,
    "exit 0",
  ];
}

function nativeCommand(event: string, target: CommandTarget): string[] {
  const hook = nativeHook(event);
  const run =
    event === GUARD_EVENT
      ? `exec "$b" hook ${hook.name}`
      : `"$b" hook ${hook.name} --harness ${target.harness} >/dev/null; exit 0`;
  return [
    `b=${shQuote(join(target.cacheDir, "current", "orch"))}`,
    `if ${hook.killSwitch}=0 "$b" hook ${hook.name} </dev/null >/dev/null 2>&1; then ${run}; fi`,
    `echo ${shQuote(FALLBACK_NOTICE)} >&2`,
  ];
}

export function hookCommand(event: string, route: HookRoute, target: CommandTarget): string {
  const killSwitch = nativeHook(event).killSwitch;
  return [
    `: ${MARKER}`,
    `[ "\${${killSwitch}:-1}" != 0 ] || exit 0`,
    ...(route === "native" ? nativeCommand(event, target) : []),
    ...legacyCommand(event, target),
  ].join("; ");
}
