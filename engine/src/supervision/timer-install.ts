// Install or remove the per-user timer for the local tick, after the lifecycle hook installer:
// a dry run by default (the exact diff plus the activation commands), `apply` to write and
// activate, and a conflict for any unit without MARKER or any value a unit cannot carry.
// Files are written only when they differ, but `install --apply` always re-runs the activation
// (systemd `daemon-reload` + `enable --now`; launchd `bootstrap` when `print` finds it unloaded),
// so a run after a failed activation enables the timer. Uninstall tolerates units that are
// already stopped or gone and removes every marked file. AO_SUPERVISION=0 makes
// `install --apply` report `disabled` and write nothing; uninstall still runs. The timer only
// runs the advisory tick.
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
  unsafeValue,
  type Scheduler,
  type UnitFile,
  type UnitTarget,
} from "./timer-units.ts";

type RunResult = { status: number; stdout: string; stderr: string };
export type Runner = (argv: readonly string[], input?: string) => RunResult;

/** Runs a scheduler command with a 10 s limit; a spawn error or timeout is status 1. */
export const spawnRunner: Runner = (argv, input) => {
  const result = spawnSync(argv[0] ?? "", argv.slice(1), {
    encoding: "utf8",
    input,
    stdio: [input === undefined ? "ignore" : "pipe", "pipe", "pipe"],
    timeout: 10_000,
  });
  const stderr = result.error === undefined ? result.stderr : result.error.message;
  return { status: result.status ?? 1, stdout: result.stdout, stderr };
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

/** The other schedulers still holding a marked timer, so an uninstall never passes over one. */
export function otherTimers(scheduler: Scheduler, target: UnitTarget, run: Runner): Scheduler[] {
  return (["systemd", "launchd", "cron"] as const).filter(
    (other) =>
      other !== scheduler &&
      (other === "cron"
        ? run(["crontab", "-l"]).stdout.includes(MARKER)
        : unitFiles(other, target).some((file) => readText(file.path)?.includes(MARKER) === true)),
  );
}

type Change = { path: string; before: string | null; after: string | null };

function failure(command: readonly string[], result: RunResult): string {
  const line = result.stderr.trim().split("\n")[0] ?? "";
  const detail = line === "" ? ` with status ${result.status}` : `: ${line}`;
  return `\`${command.join(" ")}\` failed${detail}`;
}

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

/** Only the marked line changes; every other byte, CRLF and blank lines included, is kept. */
function cronChange(options: TimerOptions): Change[] | string {
  const listed = options.run(["crontab", "-l"]);
  const empty = listed.status !== 0 && listed.stderr.includes("no crontab for");
  if (listed.status !== 0 && !empty)
    return `${failure(["crontab", "-l"], listed)}; fix crontab access and rerun (nothing was written)`;
  const before = empty ? "" : listed.stdout;
  const ours = options.action === "install" ? cronLine(options.target) : null;
  const lines: string[] = [];
  let placed = false;
  for (const line of before.split("\n")) {
    const cr = line.endsWith("\r");
    if (!(cr ? line.slice(0, -1) : line).endsWith(`# ${MARKER}`)) lines.push(line);
    else if (ours !== null && !placed) {
      lines.push(cr ? `${ours}\r` : ours);
      placed = true;
    }
  }
  if (ours !== null && !placed) {
    if (lines.at(-1) === "") lines.pop();
    lines.push(ours, "");
  }
  const after = lines.join("\n");
  return before === after ? [] : [{ path: "crontab", before, after }];
}

function activation(
  options: TimerOptions,
  files: readonly UnitFile[],
  changed: boolean,
): string[][] {
  const install = options.action === "install";
  const domain = `gui/${options.uid}`;
  if (options.scheduler === "systemd") {
    const timer = `${UNIT}.timer`;
    const reload = ["systemctl", "--user", "daemon-reload"];
    return install
      ? [reload, ["systemctl", "--user", "enable", "--now", timer]]
      : [["systemctl", "--user", "disable", "--now", timer], reload];
  }
  if (options.scheduler === "launchd") {
    const bootstrap = ["launchctl", "bootstrap", domain, files[0]?.path ?? ""];
    // An unchanged plist is only bootstrapped when `print` finds it unloaded.
    const first = ["launchctl", changed ? "bootout" : "print", `${domain}/${LABEL}`];
    return install ? [first, bootstrap] : [first];
  }
  return changed ? [["crontab", "-"]] : [];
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

/** Stopping a unit that is not loaded or already gone is not a failure. */
const TOLERATED = new Set(["bootout", "disable"]);

function activate(
  options: TimerOptions,
  commands: readonly string[][],
  cron: string,
): string | null {
  for (const command of commands) {
    const result = options.run(command, command[0] === "crontab" ? cron : undefined);
    const verb = (command[0] === "systemctl" ? command[2] : command[1]) ?? "";
    if (verb === "print") {
      if (result.status === 0) return null;
      continue;
    }
    if (result.status !== 0 && !TOLERATED.has(verb)) return failure(command, result);
  }
  return null;
}

function conflict(reason: string): TimerPlan {
  return { status: "conflict", diff: "", commands: [], reason };
}

export function planTimer(options: TimerOptions): TimerPlan {
  const unsafe = unsafeValue(options.scheduler, options.target);
  if (unsafe !== null) return conflict(unsafe);
  const files = unitFiles(options.scheduler, options.target);
  const found = options.scheduler === "cron" ? cronChange(options) : fileChanges(options);
  if (typeof found === "string") return conflict(found);
  const install = options.action === "install";
  const changed = found.length > 0;
  const commands = changed || install ? activation(options, files, changed) : [];
  const status = changed ? "changed" : "unchanged";
  const plan: TimerPlan = { status, diff: render(found), commands, reason: null };
  if (!options.apply || commands.length === 0) return plan;
  if (install && options.env.AO_SUPERVISION === "0")
    return { ...plan, status: "disabled", reason: "supervision disabled via AO_SUPERVISION=0" };
  // systemd stops the timer before its files go, and reloads after they change.
  const stopFirst = !install && options.scheduler === "systemd";
  if (stopFirst) activate(options, commands.slice(0, 1), "");
  if (changed && options.scheduler !== "cron") write(found);
  const reason = activate(options, commands.slice(stopFirst ? 1 : 0), found[0]?.after ?? "");
  return reason === null ? plan : { ...plan, status: "conflict", reason };
}
