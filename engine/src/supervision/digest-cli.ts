// `node engine/src/supervision/entry.ts supervise digest [--repo OWNER/NAME] [--full] [--after RANK]
// [--assets FILE] [--now ISO]`: the fleet exception digest (digest.ts) over every
// `preferences.fleet.supervisor_plans_dirs` dir (digest-dir.ts), which the cross-repository
// orchestrator pulls on its own turn; it never wakes an owner. stdout is one JSON line; notes,
// unparsed plans included, go to stderr (at most 50 lines). Only a read without `--repo` or
// `--after` (even `--after 0`) moves the read marks, after its digest is written, and never past
// an exception it did not list, so paging, a full budget or a closed stdout never hides one. assets.yaml
// is read as a regular file (a link to one is followed), so a FIFO is refused, never waited on. Off switches, before any file is read: AO_SUPERVISION=0, then
// AO_FLEET_SUPERVISOR=off; `fleet.supervisor: off` (the default) and `tick.sources` without `local`
// print a note naming the per-plan route and write nothing. Exit codes follow tick: a problem with
// the inputs is one `error:` line with exit 0, a usage error exits 2, and an invalid
// AO_FLEET_SUPERVISOR (checked before assets.yaml is read) or a bug exits 1.
import { writeSync } from "node:fs";
import { homedir } from "node:os";
import process from "node:process";

import { assetsPath, loadAssets, preference } from "../core/assets.ts";
import { assetBytes, readDir, saveMarks, type Dir } from "./digest-dir.ts";
import { buildDigest, type DigestRow } from "./digest.ts";
import { fleetSettings, switchError } from "./fleet-settings.ts";
import { claimDay, tickSettings } from "./settings.ts";
import { parseInstant } from "./text.ts";
import { timerMinutes } from "./timer-units.ts";

const USAGE =
  "usage: supervise digest [--repo OWNER/NAME] [--full] [--after RANK] [--assets FILE] [--now ISO]\n";
const MAX_NOTES = 50;
const OFF = "use orch.py board --json --exceptions or the per-plan tick";
const UNAVAILABLE =
  "is missing or unreadable; restore it or remove it from preferences.fleet.supervisor_plans_dirs";

type Env = Readonly<Record<string, string | undefined>>;
/** Where output goes: process.stdout and process.stderr, or a test's buffers. */
export type Write = (stream: "stdout" | "stderr", text: string) => void;
/** stdout is written synchronously, so a closed reader (EPIPE) throws here instead of later. */
const toProcess: Write = (stream, text) => {
  if (stream === "stderr") {
    process.stderr.write(text);
    return;
  }
  const bytes = new TextEncoder().encode(text);
  for (let at = 0; at < bytes.length;) at += writeSync(1, bytes, at);
};

interface Options {
  repo?: string;
  full: boolean;
  after?: number;
  assets?: string;
  now?: string;
}

function parse(argv: readonly string[]): Options | undefined {
  const options: Options = { full: false };
  for (let index = 0; index < argv.length; index++) {
    const flag = argv[index];
    if (flag === "--full") {
      options.full = true;
      continue;
    }
    index += 1;
    const value = argv[index];
    const rank = Number(value);
    if (value === undefined || value === "" || value.startsWith("--")) return undefined;
    else if (flag === "--repo") options.repo = value.toLowerCase();
    else if (flag === "--assets") options.assets = value;
    else if (flag === "--now") options.now = value;
    else if (
      flag === "--after" &&
      Number.isSafeInteger(rank) &&
      rank >= 0 &&
      String(rank) === value
    )
      options.after = rank;
    else return undefined;
  }
  return options;
}

function report(write: Write, notes: readonly string[]): number {
  for (const note of notes.slice(0, MAX_NOTES)) write("stderr", `note: ${note}\n`);
  if (notes.length > MAX_NOTES) write("stderr", `note: ${notes.length - MAX_NOTES} more note(s)\n`);
  return 0;
}

/** One error line with its repair; exit 0 for the inputs, so a timer never flaps. */
function fail(write: Write, action: string, code = 0): number {
  write("stderr", `error: 1 problem(s); action: ${action}\n`);
  return code;
}

function digest(options: Options, env: Env, home: string, write: Write): number {
  const path = options.assets ?? assetsPath(env, home);
  const loaded = loadAssets(path, assetBytes);
  if (!loaded.ok) return fail(write, loaded.message);
  const fleet = fleetSettings(loaded.assets, path, env, home);
  if ("error" in fleet) return fail(write, fleet.error, 1);
  const settings = tickSettings(loaded.assets);
  const notes = [...fleet.notes, ...settings.notes];
  if (!fleet.enabled) return report(write, [...notes, `fleet supervisor is off; ${OFF}`]);
  if (!settings.local) return report(write, [...notes, `tick.sources excludes local; ${OFF}`]);
  const now = parseInstant(options.now ?? new Date().toISOString());
  if (now === undefined) return fail(write, "pass --now as an ISO timestamp");
  const timer = timerMinutes(preference(loaded.assets, "tick.timer_minutes"));
  const day = claimDay(now.micros / 1000, settings.zone);
  const tick = { stall: settings.stall, statePrefixes: settings.statePrefixes };
  const drill = options.repo !== undefined || options.after !== undefined;
  const run = {
    drill,
    now,
    day,
    home,
    staleMs: timer.minutes * 120_000,
    maxChars: settings.maxChars,
    tick,
  };
  const dirs = new Map<string, Dir>();
  const rows: DigestRow[] = [];
  for (const dir of fleet.plansDirs) {
    const read = readDir(dir, run);
    if ("kind" in read) notes.push(`plans dir ${read.dir ?? dir} ${UNAVAILABLE}`);
    else dirs.set(dir, read);
    rows.push(...("kind" in read ? [read] : read.rows));
    notes.push(...("kind" in read ? [] : read.notes));
  }
  const all = [...dirs.values()];
  const sum = (count: (dir: Dir) => number) => all.reduce((total, dir) => total + count(dir), 0);
  const built = buildDigest({
    day,
    generatedAt: now.iso,
    cursor: sum((dir) => dir.cursor.cursor),
    cursorReset: all.some((dir) => dir.reset),
    cursorTruncated: all.some((dir) => dir.cursor.truncated),
    dirs: fleet.plansDirs.length,
    plans: sum((dir) => dir.plans),
    repos: new Set(all.flatMap((dir) => dir.repos)).size,
    unobserved: sum((dir) => dir.unobserved),
    notes,
    rows,
    topK: fleet.topK,
    maxTokens: fleet.maxTokens,
    full: options.full,
    after: options.after ?? 0,
    ...(options.repo === undefined ? {} : { repo: options.repo }),
  });
  try {
    write("stdout", built.text + "\n");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code ?? "a write error";
    return fail(write, `stdout closed before the digest was written (${code}); rerun with it open`);
  }
  if (!drill) notes.push(...saveMarks(dirs, built.shown));
  return report(write, notes);
}

export function runDigestCli(argv: readonly string[], env: Env, write = toProcess): number {
  const options = parse(argv);
  if (options === undefined) {
    write("stderr", USAGE);
    return 2;
  }
  if (env.AO_SUPERVISION === "0") return report(write, ["supervision is off (AO_SUPERVISION=0)"]);
  const bad = switchError(env);
  if (bad !== undefined) return fail(write, bad, 1);
  if (env.AO_FLEET_SUPERVISOR === "off")
    return report(write, [`fleet supervisor is off (AO_FLEET_SUPERVISOR=off); ${OFF}`]);
  return digest(options, env, env.HOME ?? homedir(), write);
}
