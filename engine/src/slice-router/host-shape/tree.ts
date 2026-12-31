import { execFileSync } from "node:child_process";
import {
  chmodSync,
  cpSync,
  lstatSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { guardDefer, isWriteGuardOutput } from "../../../tooling/parity/write-guard.ts";
import { backlogMicros } from "../../backlog/timestamp.ts";
import { holdLockDb } from "../../commands/shared/lock-db.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { lineageDump } from "./lineage-dump.ts";
import { isLaunchCommand, maskLaunchClientRequestIds } from "./scrub-launch.ts";

export { guardDefer };

export type Tree = Record<string, string>;
export type Outcome = { code: number | null; stdout: string; stderr: string };

/** Type, mode and bytes of everything below `dir`; nothing is left out. */
export function tree(dir: string): Tree {
  const found: Tree = {};
  const visit = (path: string, name: string): void => {
    const info = lstatSync(path);
    const mode = (info.mode & 0o7777).toString(8);
    if (info.isDirectory()) {
      found[name] = `dir ${mode}`;
      for (const child of readdirSync(path).sort()) visit(join(path, child), join(name, child));
    } else if (info.isSymbolicLink()) found[name] = `link ${readlinkSync(path)}`;
    else found[name] = `file ${mode} ${readFileSync(path, "latin1")}`;
  };
  visit(dir, ".");
  return found;
}

/**
 * `tree` without the permanent lock files and their SQLite sidecars. Only for a defer after a race
 * under the lock (#3000); every other defer compares the whole `tree`.
 */
export function stateTree(dir: string): Tree {
  const lock = pythonRegex(String.raw`\.lock(?:\.sqlite)?(?:-wal|-shm|-journal)?$`);
  return Object.fromEntries(Object.entries(tree(dir)).filter(([name]) => lock.exec(name) === null));
}

/**
 * The tree of a finished run. The checkout's index bytes record each copy's inodes and mtimes, so
 * its entry holds instead what Git reads from it: version, entries with their flags, resolve-undo
 * records and status. The bytes of every other file stay.
 */
function written(box: string, checkout: string, path: string, pristine?: Run): Tree {
  const found = tree(box);
  const index = join(checkout, ".git/index").slice(box.length + 1);
  const raw = found[index];
  if (raw === undefined) return found;
  const previous = pristine?.ran.previous;
  const saved = pristine?.files[index];
  if (previous !== undefined && saved !== undefined) {
    const prefix = checkout.slice(box.length + 1) + "/";
    const names = new Set([...Object.keys(found), ...Object.keys(previous)]);
    // Reuse the canonical index only when every checkout entry still matches the seed.
    if ([...names].every((name) => !name.startsWith(prefix) || found[name] === previous[name])) {
      found[index] = saved;
      return found;
    }
  }
  const env = { PATH: path, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
  const git = (...args: string[]): string =>
    execFileSync("git", args, {
      cwd: checkout,
      env: { ...env, GIT_OPTIONAL_LOCKS: "0" },
      encoding: "latin1",
    });
  const header = raw.indexOf("DIRC");
  found[index] = [
    raw.slice(0, header),
    Buffer.from(raw.slice(header, header + 8), "latin1").toString("hex"),
    git("ls-files", "--stage", "-v"),
    git("ls-files", "--resolve-undo"),
    git("status", "--porcelain=v2", "--untracked-files=all", "--ignored"),
  ].join("\n");
  return found;
}

// Random ids and the clock are the only differences allowed between the two engines.
const NOISE = {
  time: String.raw`\d{4}-\d\d-\d\dT\d\d:\d\d(?::\d\d(?:\.\d+)?)?(?:Z|[+-]\d\d:\d\d)?`,
  uuid: String.raw`[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}`,
  key: String.raw`(?<="idempotency_key": ?")[0-9a-f]{32}(?=")`,
  // The lease token `operator-turn acquire` mints, and the digest it stores.
  token: String.raw`(?<=token: )[A-Za-z0-9_-]{32}`,
  sha: String.raw`(?<="token_sha256": ")[0-9a-f]{64}(?=")`,
};

/** When one run started and ended, and every text it was given. */
export type Ran = {
  start: number;
  end: number;
  input: string;
  exactStart?: number;
  previous?: Tree;
  args?: readonly string[];
};

const AUTO_RUN_ID_FIELD = pythonRegex(
  String.raw`(?<="(?:run_id|selection)": ?")[0-9a-f]{32}(?=")`,
  "g",
);
const AUTO_SELECTION_FLAG = pythonRegex(String.raw`(?<=--selection[ =])[0-9a-f]{32}\b`, "g");

/** Overrides implicitly request an auto run ID unless one was supplied. */
function isSelectAutoRunId(args: readonly string[] | undefined): boolean {
  if (args === undefined) return false;
  let command: string | undefined;
  let runId: string | undefined;
  let override = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i] ?? "";
    if (arg === "--") break;
    if (command === undefined) {
      if (arg === "--harness") {
        i++;
        continue;
      }
      if (arg.startsWith("--harness=")) continue;
      command = arg;
      if (command !== "select" && command !== "escalate") return false;
      continue;
    }
    if (arg === "--override" || arg.startsWith("--override=")) override = true;
    if (arg === "--run-id") {
      runId = args[i + 1];
      i++;
    } else if (arg.startsWith("--run-id=")) {
      runId = arg.slice("--run-id=".length);
    }
  }
  return (
    (command === "select" && (runId === "auto" || (runId === undefined && override))) ||
    (command === "escalate" && (runId === "auto" || runId === undefined))
  );
}

// Anchored at the start of a ledger line, so an object nested in another row never matches.
const RESERVATION = pythonRegex(
  String.raw`^((?:file [0-7]+ )?\{"ts":"([^"]+)","event":"dispatch",[^{}]*?"expires_at":")([^"]+)`,
  "gm",
);
// Whole seconds and canonical: a fraction or hour 24 is not what either engine writes.
const SECONDS = pythonRegex(String.raw`^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d[+-]\d\d:[0-5]\d\Z`);
const seconds = (stamp: string): number | null =>
  SECONDS.test(stamp) ? backlogMicros(stamp) : null;

/** A retro reservation's expiry, masked only when it is exactly two hours after a time of the run. */
const scrubExpiry = (text: string, { start, end, input }: Ran): string =>
  text.replaceAll(RESERVATION, (whole: string, head: string, ts: string, expires: string) => {
    const [made, until] = [seconds(ts), seconds(expires)];
    if (made === null || until === null || until - made !== 7_200_000_000) return whole;
    const own = made >= start * 1000 && made <= end * 1000 && !input.includes(expires);
    return own ? `${head}<ts+2h>` : whole;
  });

/**
 * Masks the values a run made itself: an id its input does not hold, and a time that is also inside
 * the run (whole seconds). A row whose command derives a later time pins `--now`.
 */
function scrub(text: string, ran: Ran): string {
  const { start, end, input } = ran;
  const own = (value: string): boolean => {
    const then = Date.parse(value);
    return then >= start && then <= end;
  };
  return Object.entries(NOISE).reduce(
    (done, [kind, source]) =>
      done.replaceAll(pythonRegex(source, "g"), (value: string) =>
        input.includes(value) || (kind === "time" && !own(value)) ? value : `<${kind}>`,
      ),
    scrubExpiry(text, ran),
  );
}

const NUMBER = pythonRegex(
  String.raw`(?<![0-9A-Za-z_.])[+-]?(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)(?:[eE][+-]?[0-9]+)?(?![0-9A-Za-z_])`,
  "g",
);

function inputHasNumber(ran: Ran, value: number): boolean {
  const texts = [
    ran.input,
    ...Object.keys(ran.previous ?? {}),
    ...Object.values(ran.previous ?? {}),
  ];
  for (const text of texts)
    for (const [token] of text.matchAll(NUMBER)) if (Number(token) === value) return true;
  return false;
}

/**
 * One written file, ready to compare across engines. A lock database's header bytes 96-99 hold the
 * version of the SQLite library that last wrote it (Python and Node link their own).
 */
export function comparableFile(name: string, text: string, ran: Ran): string {
  const summary = pythonRegex(String.raw`(?:^|/)\.worktrees-([0-9a-f]{64})\.json\Z`).exec(name);
  if (summary) {
    const stamp = pythonRegex(
      String.raw`^file 600 \{"repo":"([0-9a-f]{64})","at":([1-9][0-9]*(?:\.[0-9]+)?),"min_idle_hours":`,
    ).exec(text);
    const at = stamp?.[2];
    const num = Number(at);
    const ms = num * 1000;
    if (
      stamp?.[1] === summary[1] &&
      at !== undefined &&
      ran.previous?.[name] === undefined &&
      ran.exactStart !== undefined &&
      ms >= ran.exactStart &&
      ms <= ran.end &&
      !inputHasNumber(ran, num)
    )
      return text.replace('"at":' + at, '"at":<time>');
    return text;
  }
  if (name.endsWith("/lineage.db")) return lineageDump(text, ran);
  if (!name.endsWith(".lock.sqlite")) {
    return name.endsWith(".payload.json") && isLaunchCommand(ran.args)
      ? maskLaunchClientRequestIds(text, ran, (rest) => scrub(rest, ran))
      : scrub(text, ran);
  }
  const start = text.indexOf("SQLite format 3");
  if (start === -1) return text;
  const version = Buffer.from(text.slice(start + 96, start + 100), "latin1");
  if (version.length !== 4 || Math.floor(version.readUInt32BE() / 1_000_000) !== 3) return text;
  return `${text.slice(0, start + 96)}<library>${text.slice(start + 100)}`;
}

export type Run = { outcome: Outcome; files: Tree; ran: Ran };

export const fixtureHostId = "home/.local/state/agent-orchestration/host-id";

export function newHostId({ files, ran }: Run): string | undefined {
  const id = pythonRegex(String.raw`^file 600 ([0-9a-f]{32})\n\Z`).exec(
    files[fixtureHostId] ?? "",
  )?.[1];
  return ran.previous?.[fixtureHostId] === undefined && id !== undefined && !ran.input.includes(id)
    ? id
    : undefined;
}

/** Runs `act` on the host built in `box`, and keeps what it left and when it ran. */
export function observe(
  box: string,
  checkout: string,
  path: string,
  args: string[],
  act: () => Outcome,
  pristine?: Run,
): Run {
  const previous = tree(box);
  const input = [...args, ...Object.values(previous)].join("\n");
  const exactStart = Date.now();
  const start = Math.floor(exactStart / 1000) * 1000;
  const outcome = act();
  const ran = { start, exactStart, end: Date.now(), input, previous, args };
  return { outcome, files: written(box, checkout, path, pristine), ran };
}

// Python rebuilds these from the ledger; the engine reads and writes none (#1708, decision 2).
// Python's `_forge_states` also takes `.forge-states.json.lock.sqlite` on read-only runs, while
// `forge-cache.ts` only locks on write (readers rely on atomic rename).
const derived = (name: string): boolean =>
  (name.includes("/ledger.jsonl") && name.endsWith("-cache.json")) ||
  name.endsWith("/.forge-states.json.lock.sqlite");

/**
 * A run with the ids and times it made itself masked, ready to compare with another engine's.
 * `againstPython` also drops the caches Python writes and the engine does not; between two
 * engines that is off, so a file only one of them wrote shows. The native-vs-Node comparison that
 * uses it (tooling/parity/must-native.ts, vercel-labs/scriptc#5798) is provisional; its permanent
 * home is https://github.com/swarm-ax/swarmready/issues/775.
 */
export function comparable(run: Run, againstPython: boolean): Pick<Run, "outcome" | "files"> {
  const { outcome, files, ran } = run;
  const hostId = newHostId(run);
  const autoIds = isSelectAutoRunId(ran.args) ? new Map<string, string>() : undefined;
  const maskAutoId = (value: string): string => {
    if (autoIds === undefined || ran.input.includes(value)) return value;
    const existing = autoIds.get(value);
    if (existing !== undefined) return existing;
    const label = `<auto-run-id-${autoIds.size + 1}>`;
    autoIds.set(value, label);
    return label;
  };
  const maskAuto = (text: string): string =>
    autoIds === undefined
      ? text
      : text.replaceAll(AUTO_SELECTION_FLAG, maskAutoId).replaceAll(AUTO_RUN_ID_FIELD, maskAutoId);
  const file = (name: string, text: string) => {
    const value = comparableFile(name, text, ran);
    const masked = name.endsWith(".lock.sqlite") ? value : maskAuto(value);
    if (hostId === undefined) return masked;
    if (name === fixtureHostId) return "file 600 <host-id>\n";
    if (name.endsWith("/ledger.jsonl"))
      return masked.replaceAll(pythonRegex(`("host_id": ?")${hostId}(")`, "g"), "$1<host-id>$2");
    return masked;
  };
  const stdout = maskAuto(scrub(outcome.stdout, ran));
  const stderr = maskAuto(scrub(outcome.stderr, ran));
  const sortedNames = Object.keys(files)
    .filter((name) => !(againstPython && derived(name)))
    .sort();
  return {
    outcome: { ...outcome, stdout, stderr },
    files: Object.fromEntries(sortedNames.map((name) => [name, file(name, files[name] ?? "")])),
  };
}

const REFUSAL_LINES = ["error:", "action:", "note:", "usage:"];

/**
 * Exit 1 or 2 with nothing but error, usage and next-step lines: the command answered nothing.
 * argparse names the parser that refuses: `orch.py <command>: error:`, or `orch.py: error:` for
 * words no subcommand takes.
 */
export function refusal({ code, stdout, stderr }: Outcome): boolean {
  if (code !== 1 && code !== 2) return false;
  if (isWriteGuardOutput(stderr)) return false;
  return `${stdout}${stderr}`
    .split("\n")
    .every(
      (line) =>
        line === "" ||
        REFUSAL_LINES.some((start) => line.startsWith(start)) ||
        line.startsWith("orch.py ") ||
        line.startsWith("orch.py: ") ||
        line.startsWith(" "),
    );
}

/**
 * Makes `dir` a checkout with a base commit (also `origin/main`) and one change on `main`, with
 * fixed authors and dates. Fetching is disabled: the remote only names the plan's repository.
 */
function commit(dir: string, path: string): { base: string; head: string } {
  const who = { NAME: "fixture", EMAIL: "fixture@example.invalid", DATE: "2026-12-01T00:00:00Z" };
  const env: Record<string, string> = { PATH: path, GIT_CONFIG_GLOBAL: "/dev/null" };
  env.GIT_CONFIG_NOSYSTEM = "1";
  for (const [key, value] of Object.entries(who))
    for (const role of ["AUTHOR", "COMMITTER"]) env[`GIT_${role}_${key}`] = value;
  const git = (...args: string[]): string =>
    execFileSync("git", ["-c", "maintenance.auto=0", "-c", "gc.auto=0", ...args], {
      cwd: dir,
      env,
      encoding: "utf8",
    }).trim();
  git("init", "-q", "-b", "main", "--template=");
  git("config", "maintenance.auto", "false");
  git("config", "gc.auto", "0");
  git("add", ".agents");
  git("commit", "-qm", "base");
  const base = git("rev-parse", "HEAD");
  git("update-ref", "refs/remotes/origin/main", base);
  git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
  git("add", "-A");
  git("commit", "-qm", "change");
  git("remote", "add", "origin", "https://github.com/maintainers/orchard.git");
  git("config", "protocol.allow", "never");
  return { base, head: git("rev-parse", "HEAD") };
}

/**
 * A fresh copy of the host in `box` (`home`, and the checkout `orchard`) with `{box}` and `{now}`
 * filled in its ledger, and the two commits of its checkout.
 */
export function buildHost(
  box: string,
  now: string,
  path: string,
  retroLock = false,
): { base: string; head: string } {
  const shape = fileURLToPath(new URL("./", import.meta.url));
  const home = join(box, "home");
  const work = join(box, "orchard");
  rmSync(box, { recursive: true, force: true });
  cpSync(join(shape, "home"), home, { recursive: true });
  cpSync(join(shape, "work"), work, { recursive: true });
  // JSON emits the plan mtime itself. Keep it identical across fresh copies.
  const boardPlan = join(home, "board-json/plans/garden.md");
  const boardMtime = 1_796_083_200;
  utimesSync(boardPlan, boardMtime, boardMtime);
  const state = join(home, ".config/agent-orchestration");
  // A page dates each plan by its mtime, so every copy gets one. It is ahead of `now`: the age of
  // a plan stays 0, as of a fresh copy, whenever each engine runs.
  const plans = join(state, "plans");
  // Made here: the compiler comparison rejects a committed link among the engine sources.
  symlinkSync("../../../notes/shared-plan.md", join(state, "plans/irrigation.md"));
  const ahead = Date.parse(now) / 1000 + 86_400;
  for (const name of readdirSync(plans)) utimesSync(join(plans, name), ahead, ahead);
  const ledger = join(state, "ledger.jsonl");
  const rows = readFileSync(ledger, "utf8").replaceAll("{box}", box).replaceAll("{now}", now);
  writeFileSync(ledger, rows);
  if (retroLock) holdLockDb(ledger + ".retro.lock.sqlite").release();
  // Git keeps no directory or private file modes, and the receipt store requires both.
  const receipts = `${ledger}.receipts`;
  chmodSync(receipts, 0o700);
  for (const name of readdirSync(receipts)) chmodSync(join(receipts, name), 0o600);
  return commit(work, path);
}
