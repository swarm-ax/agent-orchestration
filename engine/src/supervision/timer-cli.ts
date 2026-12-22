// `timer install|uninstall [--scheduler systemd|launchd|cron] [--apply] [--allow-transient-path]
// [--allow-root]`: without --apply it prints the exact diff and the activation commands and
// writes nothing; any other flag is a usage error. The unit runs this engine's pinned node (else
// the current one) on entry.ts `tick`, with the assets file named by AGENT_ORCHESTRATION_ASSETS
// at install time, and `preferences.tick.timer_minutes` as cadence. Install refuses an engine
// under the temp dir or in a linked Git worktree, whose paths go away
// (`--allow-transient-path` overrides), and root, whose home is not the coordinator's
// (`--allow-root` overrides). Uninstall also exits 1 with one `error:` line per other scheduler
// that still holds a marked timer, naming its `--scheduler` rerun.
import { existsSync, realpathSync, statSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, sep } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

import { assetsPath, loadAssets, preference } from "../core/assets.ts";
import { consultsLocal, tickSources } from "./sources.ts";
import { readText } from "./state.ts";
import { detectScheduler, otherTimers, planTimer, spawnRunner as run } from "./timer-install.ts";
import { shellWord, timerMinutes, type Scheduler, type UnitTarget } from "./timer-units.ts";

type Env = Readonly<Record<string, string | undefined>>;

const USAGE =
  "usage: timer install|uninstall [--scheduler systemd|launchd|cron] [--apply] [--allow-transient-path] [--allow-root]\n";
const SCHEDULERS: readonly Scheduler[] = ["systemd", "launchd", "cron"];
const FLAGS = new Set(["--apply", "--allow-transient-path", "--allow-root"]);

interface TimerArgs {
  action: "install" | "uninstall";
  scheduler: Scheduler | undefined;
  flags: Set<string>;
}

function parse(argv: readonly string[]): TimerArgs | undefined {
  const [action, ...rest] = argv;
  if (action !== "install" && action !== "uninstall") return undefined;
  const args: TimerArgs = { action, scheduler: undefined, flags: new Set() };
  for (let index = 0; index < rest.length; index += 1) {
    const flag = rest[index] ?? "";
    const named = SCHEDULERS.find((scheduler) => scheduler === rest[index + 1]);
    if (flag === "--scheduler" && args.scheduler === undefined && named !== undefined) {
      args.scheduler = named;
      index += 1;
    } else if (FLAGS.has(flag)) args.flags.add(flag);
    else return undefined;
  }
  return args;
}

function real(path: string): string {
  return existsSync(path) ? realpathSync(path) : path;
}

function linkedWorktree(path: string): string | null {
  for (let dir = dirname(path); ; dir = dirname(dir)) {
    try {
      return statSync(join(dir, ".git")).isFile() ? dir : null;
    } catch {
      if (dirname(dir) === dir) return null;
    }
  }
}

export interface GuardOptions {
  paths: readonly string[];
  uid: number;
  allowRoot: boolean;
  allowTransient: boolean;
  tmpRoots: readonly string[];
}

const STABLE = "install from a stable checkout or pass --allow-transient-path";

/** Why `timer install` must not write a unit for these paths, or null. */
export function installGuard(options: GuardOptions): string | null {
  if (options.uid === 0 && !options.allowRoot)
    return "timer install runs as root; run it as the user whose plans it supervises or pass --allow-root";
  if (options.allowTransient) return null;
  for (const path of options.paths) {
    const resolved = real(path);
    for (const root of options.tmpRoots) {
      const base = real(root);
      if (resolved === base || resolved.startsWith(base + sep))
        return `${path} is under the temp dir ${root}; ${STABLE}`;
    }
    const worktree = linkedWorktree(resolved);
    if (worktree !== null)
      return `${path} is inside the linked Git worktree ${worktree}; ${STABLE}`;
  }
  return null;
}

function under(env: Env, home: string, key: string, fallback: string): string {
  const value = env[key];
  return value !== undefined && value !== "" ? value : join(home, fallback);
}

function unitTarget(env: Env, home: string, minutes: number): UnitTarget {
  const pinned = fileURLToPath(new URL("../../node_modules/.bin/node", import.meta.url));
  const assets = env.AGENT_ORCHESTRATION_ASSETS;
  const cache = under(
    env,
    home,
    "XDG_CACHE_HOME",
    process.platform === "darwin" ? "Library/Caches" : ".cache",
  );
  return {
    minutes,
    node: existsSync(pinned) ? pinned : process.execPath,
    entry: fileURLToPath(new URL("./entry.ts", import.meta.url)),
    ...(assets !== undefined && assets !== "" ? { assets } : {}),
    cacheDir: join(cache, "agent-orchestration", "node-compile-cache"),
    home,
    configHome: under(env, home, "XDG_CONFIG_HOME", ".config"),
  };
}

const LLM_ONLY =
  "tick.sources is llm, so each tick only says so; set preferences.tick.sources to local or auto";

function cadence(env: Env, home: string): { minutes: number; notes: string[] } {
  const loaded = loadAssets(assetsPath(env, home), (file) => {
    const text = readText(file);
    return text === undefined ? undefined : new TextEncoder().encode(text);
  });
  if (!loaded.ok) return { minutes: 5, notes: [] };
  const timer = timerMinutes(preference(loaded.assets, "tick.timer_minutes"));
  const notes = timer.note === undefined ? [] : [timer.note];
  if (!consultsLocal(tickSources(loaded.assets))) notes.push(LLM_ONLY);
  return { minutes: timer.minutes, notes };
}

export function runTimerCli(argv: readonly string[], env: Env): number {
  const args = parse(argv);
  if (args === undefined) {
    process.stderr.write(USAGE);
    return 2;
  }
  const home = env.HOME ?? homedir();
  const every = cadence(env, home);
  for (const note of every.notes) process.stderr.write(`note: ${note}\n`);
  const target = unitTarget(env, home, every.minutes);
  const uid = process.getuid?.() ?? 0;
  const apply = args.flags.has("--apply");
  const refused =
    args.action === "install"
      ? installGuard({
          paths: [target.node, target.entry],
          uid,
          allowRoot: args.flags.has("--allow-root"),
          allowTransient: args.flags.has("--allow-transient-path"),
          tmpRoots: [tmpdir(), "/tmp", "/var/tmp"],
        })
      : null;
  if (refused !== null) {
    process.stderr.write(`error: 1 problem(s); action: ${refused}\n`);
    return 1;
  }
  const scheduler = args.scheduler ?? detectScheduler(process.platform, run);
  const plan = planTimer({ action: args.action, scheduler, apply, uid, env, run, target });
  process.stdout.write(plan.diff);
  const reason = plan.reason === null ? "" : ` (${plan.reason})`;
  process.stderr.write(`${plan.status}: ${scheduler} timer${reason}\n`);
  if (plan.status === "changed" && !apply) {
    for (const command of plan.commands)
      process.stderr.write(`next: ${command.map(shellWord).join(" ")}\n`);
    process.stderr.write(`action: rerun timer ${args.action} with --apply to write and activate\n`);
  }
  const left = args.action === "uninstall" ? otherTimers(scheduler, target, run) : [];
  for (const other of left)
    process.stderr.write(
      `error: 1 problem(s); action: a ${other} timer remains; rerun timer uninstall --scheduler ${other} --apply\n`,
    );
  return plan.status === "conflict" || left.length > 0 ? 1 : 0;
}
