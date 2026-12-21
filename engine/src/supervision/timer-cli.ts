// `timer install|uninstall [--scheduler systemd|launchd|cron] [--apply]`: without --apply it
// prints the exact diff and the activation commands and writes nothing. The unit runs this
// engine's pinned node (else the current one) on entry.ts `tick`, with the assets file named by
// AGENT_ORCHESTRATION_ASSETS at install time, and `preferences.tick.timer_minutes` as cadence.
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

import { assetsPath, loadAssets, preference } from "../core/assets.ts";
import { consultsLocal, tickSources } from "./sources.ts";
import { readText } from "./state.ts";
import { detectScheduler, planTimer, spawnRunner as run } from "./timer-install.ts";
import { shellWord, timerMinutes, type Scheduler } from "./timer-units.ts";

type Env = Readonly<Record<string, string | undefined>>;

const USAGE = "usage: timer install|uninstall [--scheduler systemd|launchd|cron] [--apply]\n";
const SCHEDULERS = new Set(["systemd", "launchd", "cron"]);

function under(env: Env, home: string, key: string, fallback: string): string {
  const value = env[key];
  return value !== undefined && value !== "" ? value : join(home, fallback);
}

function tickArgv(env: Env): string[] {
  const pinned = fileURLToPath(new URL("../../node_modules/.bin/node", import.meta.url));
  const node = existsSync(pinned) ? pinned : process.execPath;
  const entry = fileURLToPath(new URL("./entry.ts", import.meta.url));
  const assets = env.AGENT_ORCHESTRATION_ASSETS;
  return [
    node,
    entry,
    "tick",
    ...(assets !== undefined && assets !== "" ? ["--assets", assets] : []),
  ];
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
  const [action, ...flags] = argv;
  const at = flags.indexOf("--scheduler");
  const chosen = at === -1 ? undefined : flags[at + 1];
  const known = flags.every(
    (flag, i) => flag === "--apply" || (i === at && at !== -1) || i === at + 1,
  );
  if (
    (action !== "install" && action !== "uninstall") ||
    !known ||
    (at !== -1 && !SCHEDULERS.has(chosen ?? ""))
  ) {
    process.stderr.write(USAGE);
    return 2;
  }
  const home = env.HOME ?? homedir();
  const mac = process.platform === "darwin";
  const every = cadence(env, home);
  for (const note of every.notes) process.stderr.write(`note: ${note}\n`);
  const scheduler = (chosen as Scheduler | undefined) ?? detectScheduler(process.platform, run);
  const cache = under(env, home, "XDG_CACHE_HOME", mac ? "Library/Caches" : ".cache");
  const plan = planTimer({
    action,
    scheduler,
    apply: flags.includes("--apply"),
    uid: process.getuid?.() ?? 0,
    env,
    run,
    target: {
      minutes: every.minutes,
      argv: tickArgv(env),
      cacheDir: join(cache, "agent-orchestration", "node-compile-cache"),
      home,
      configHome: under(env, home, "XDG_CONFIG_HOME", ".config"),
    },
  });
  process.stdout.write(plan.diff);
  const reason = plan.reason === null ? "" : ` (${plan.reason})`;
  process.stderr.write(`${plan.status}: ${scheduler} timer${reason}\n`);
  if (plan.status === "changed" && !flags.includes("--apply")) {
    for (const command of plan.commands)
      process.stderr.write(`next: ${command.map(shellWord).join(" ")}\n`);
    process.stderr.write(`action: rerun timer ${action} with --apply to write and activate\n`);
  }
  return plan.status === "conflict" ? 1 : 0;
}
