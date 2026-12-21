// Install or remove the per-user timer for the local tick, after the lifecycle hook installer:
// a dry run by default (the exact diff plus the activation commands), `apply` to write and
// activate, idempotent re-install, and a conflict for any unit without MARKER. AO_SUPERVISION=0
// makes `install --apply` report `disabled` and write nothing; uninstall still runs. The timer
// only runs the advisory tick.
import { spawnSync } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

import { unifiedDiff } from "../lifecycle-install-diff.ts";
import { readText } from "./state.ts";
import {
  cronLine,
  LABEL,
  MARKER,
  UNIT,
  unitFiles,
  type Scheduler,
  type UnitFile,
  type UnitTarget,
} from "./timer-units.ts";

export type Runner = (
  argv: readonly string[],
  input?: string,
) => { status: number; stdout: string };

/** Runs a scheduler command with a 10 s limit; stderr is dropped, a missing tool is status 1. */
export const spawnRunner: Runner = (argv, input) => {
  const result = spawnSync(argv[0] ?? "", argv.slice(1), {
    encoding: "utf8",
    input,
    stdio: [input === undefined ? "ignore" : "pipe", "pipe", "ignore"],
    timeout: 10_000,
  });
  return { status: result.status ?? 1, stdout: result.stdout };
};

export interface TimerOptions {
  action: "install" | "uninstall";
  scheduler: Scheduler;
  apply: boolean;
  target: UnitTarget;
  uid: number;
  env: Readonly<Record<string, string | undefined>>;
  run: Runner;
}

export interface TimerPlan {
  status: "changed" | "unchanged" | "conflict" | "disabled";
  diff: string;
  commands: string[][];
  reason: string | null;
}

/** launchd on macOS; systemd when the user manager answers; cron otherwise. */
export function detectScheduler(platform: string, run: Runner): Scheduler {
  if (platform === "darwin") return "launchd";
  return run(["systemctl", "--user", "show-environment"]).status === 0 ? "systemd" : "cron";
}

type Change = { path: string; before: string | null; after: string | null };

function fileChanges(options: TimerOptions): Change[] | string {
  const changes: Change[] = [];
  for (const file of unitFiles(options.scheduler, options.target)) {
    const before = readText(file.path) ?? null;
    if (before !== null && !before.includes(MARKER))
      return `${file.path} exists without the ${MARKER} marker; move it away or pick another --scheduler`;
    const after = options.action === "install" ? file.text : null;
    if (before !== after) changes.push({ path: file.path, before, after });
  }
  return changes;
}

function cronChange(options: TimerOptions): Change[] {
  const listed = options.run(["crontab", "-l"]);
  const before = listed.status === 0 ? listed.stdout : "";
  const kept = before.split("\n").filter((line) => line !== "" && !line.endsWith(`# ${MARKER}`));
  if (options.action === "install") kept.push(cronLine(options.target));
  const after = kept.length === 0 ? "" : kept.join("\n") + "\n";
  return before === after ? [] : [{ path: "crontab", before, after }];
}

function activation(options: TimerOptions, files: readonly UnitFile[]): string[][] {
  const install = options.action === "install";
  if (options.scheduler === "systemd") {
    const timer = `${UNIT}.timer`;
    const reload = ["systemctl", "--user", "daemon-reload"];
    return install
      ? [reload, ["systemctl", "--user", "enable", "--now", timer]]
      : [["systemctl", "--user", "disable", "--now", timer], reload];
  }
  if (options.scheduler === "launchd") {
    const bootout = ["launchctl", "bootout", `gui/${options.uid}/${LABEL}`];
    const plist = files[0]?.path ?? "";
    return install ? [bootout, ["launchctl", "bootstrap", `gui/${options.uid}`, plist]] : [bootout];
  }
  return [["crontab", "-"]];
}

function render(changes: readonly Change[]): string {
  return changes
    .map((change) => unifiedDiff(change.path, change.before, change.after ?? ""))
    .join("");
}

function write(changes: readonly Change[]): void {
  for (const change of changes) {
    if (change.after === null) {
      rmSync(change.path, { force: true });
      continue;
    }
    mkdirSync(dirname(change.path), { recursive: true });
    writeFileSync(change.path, change.after, { mode: 0o644 });
  }
}

/** Runs the activation; only a launchd `bootout` of a unit that is not loaded may fail. */
function activate(
  options: TimerOptions,
  commands: readonly string[][],
  cron: string,
): string | null {
  for (const command of commands) {
    const result = options.run(command, command[0] === "crontab" ? cron : undefined);
    if (result.status !== 0 && command[1] !== "bootout") return `\`${command.join(" ")}\` failed`;
  }
  return null;
}

export function planTimer(options: TimerOptions): TimerPlan {
  const files = unitFiles(options.scheduler, options.target);
  const found = options.scheduler === "cron" ? cronChange(options) : fileChanges(options);
  if (typeof found === "string")
    return { status: "conflict", diff: "", commands: [], reason: found };
  if (found.length === 0) return { status: "unchanged", diff: "", commands: [], reason: null };
  const commands = activation(options, files);
  const plan: TimerPlan = { status: "changed", diff: render(found), commands, reason: null };
  if (!options.apply) return plan;
  if (options.action === "install" && options.env.AO_SUPERVISION === "0")
    return { ...plan, status: "disabled", reason: "supervision disabled via AO_SUPERVISION=0" };
  // systemd stops the timer before its files go, and reloads after they change.
  const stopFirst = options.action === "uninstall" && options.scheduler === "systemd";
  const failed = stopFirst ? activate(options, commands.slice(0, 1), "") : null;
  if (failed !== null) return { ...plan, status: "conflict", reason: failed };
  if (options.scheduler !== "cron") write(found);
  const reason = activate(options, commands.slice(stopFirst ? 1 : 0), found[0]?.after ?? "");
  return reason === null ? plan : { ...plan, status: "conflict", reason };
}
