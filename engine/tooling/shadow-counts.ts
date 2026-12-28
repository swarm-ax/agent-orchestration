/**
 * Progress of the shadow comparison toward the cutover thresholds (#618), per compared form, for a
 * maintainer: `node tooling/shadow-counts.ts [--replay FILE] [--since ISO]`. Live rows come from the
 * local record; `--replay` compares earlier calls (`{"argv":[...],"cwd":"..."}` per line) offline
 * first; `--since` ignores older records. Only names are read, written or printed (README.md).
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import process from "node:process";

import { bridge } from "../src/dispatcher.ts";
import {
  formatDeferHealth,
  readDeferHealth,
  type CommandDeferHealth,
} from "../src/slice-router/defer-health.ts";
import { readRecords, readRows, recordDir } from "../src/slice-router/record.ts";
import { due } from "../src/slice-router/shadow.ts";
import { approved } from "../src/slice-router/stages.ts";
import { runNodePorted } from "../src/slice-router/wire-node.ts";

const FORMS = [
  "classify",
  "policy",
  "plan-check",
  "operator-turn status",
  "item ready",
  "history",
  "check",
];
const MATCHES = 50;
const NOTES = [
  "argument sets: only those --replay saw (live records hold no values)",
  "must-answer rows: not counted here; must-answer.process.test.ts must pass at the cited head",
];
const COUNTED = [
  "same",
  "different",
  "unstable",
  "failed",
  "defer",
  "paused",
  "sampled-out",
] as const;
const REPLAYS = "engine-shadow-replays.jsonl";

/** `rows` in the kept replays is one per distinct argument set. */
type Tally = Record<(typeof COUNTED)[number] | "rows", number>;

/** Python's answers by design, so not engine defers. */
const BY_DESIGN: ReadonlySet<unknown> = new Set(["stage not approved", "form not proven"]);

type Records = ReturnType<typeof readRecords>;
type Row = Records["records"][number];

/** The router records this when the handler threw: a broken engine, not a form it left to Python. */
const failed = (row: Row) =>
  typeof row.defer === "string" && row.defer.startsWith("handler failed");

/** The counted outcomes of each listed form. */
function tally({ records: rows }: Records): Map<string, Tally> {
  const forms = new Map<string, Tally>();
  for (const form of FORMS)
    forms.set(form, Object.fromEntries([...COUNTED, "rows"].map((name) => [name, 0])) as Tally);
  for (const row of rows) {
    const sub = typeof row.sub === "string" ? ` ${row.sub}` : "";
    const counts = forms.get(`${row.command}${sub}`);
    if (counts === undefined) continue;
    counts.rows += 1;
    for (const name of COUNTED) if (row.shadow === name) counts[name] += 1;
    if (failed(row)) counts.failed += 1;
    else if (row.defer !== undefined && !BY_DESIGN.has(row.defer)) counts.defer += 1;
  }
  return forms;
}

const columns = (counts: Tally, names: readonly (typeof COUNTED)[number][]) =>
  names.map((name) => `${name}=${counts[name]}`).join(" ");

/** Met by 50 matching runs, or else by a match for every argument set replay saw; never with a difference. */
function toward(live: Tally, again: Tally): string {
  const different = live.different + again.different;
  if (different > 0) return `blocked by ${different} different`;
  const runs = live.same + again.same;
  if (runs >= MATCHES)
    return `met: ${runs} matching runs (live ${live.same} + replay ${again.same})`;
  if (again.rows === 0) return `not met: ${runs} of ${MATCHES} matching, no argument set replayed`;
  if (again.same === again.rows) return `met: all ${again.rows} argument sets replay saw matched`;
  return `not met: ${runs} of ${MATCHES} matching, ${again.same} of ${again.rows} argument sets replay saw`;
}

/** Handler failures of every command, listed form or not, so that none reads as missing evidence. */
function failures({ records }: Records): string {
  const commands = new Map<unknown, number>();
  for (const row of records.filter(failed))
    commands.set(row.command, (commands.get(row.command) ?? 0) + 1);
  return [...commands].map(([command, count]) => `${String(command)}=${count}`).join(" ") || "none";
}

/** Past this p95 wait, another process holding the reviews lock is what makes calls slow. */
const CONTENDED_MS = 5000;

/** Nearest rank of a sorted, non-empty list. */
const rank = (sorted: readonly number[], share: number) =>
  sorted[Math.ceil(share * sorted.length) - 1] ?? 0;

/** Per command that waited on the reviews lock: the wait, and the engine's own time (`ms` less it). */
function lockWaits({ records }: Records): string[] {
  const commands = new Map<string, { wait: number[]; work: number[] }>();
  for (const row of records) {
    const wait = row.lock_wait_ms;
    if (typeof wait !== "number") continue;
    const found = commands.get(row.command) ?? { wait: [], work: [] };
    found.wait.push(wait);
    found.work.push(Math.max(0, row.ms - wait));
    commands.set(row.command, found);
  }
  return [...commands].map(([command, { wait, work }]) => {
    const waits = wait.toSorted((a, b) => a - b);
    const worked = work.toSorted((a, b) => a - b);
    const high = rank(waits, 0.95);
    return (
      `lock wait ${command}: calls=${waits.length} lock_wait_ms p50=${rank(waits, 0.5)} ` +
      `p95=${high} max=${rank(waits, 1)} work_ms p95=${rank(worked, 0.95)}` +
      (high > CONTENDED_MS ? "  CONTENDED (another process holds the reviews lock)" : "")
    );
  });
}

/** The released report covers the same day as its defer health. */
const lastDay = ({ records, skipped }: Records): Records => ({
  records: records.filter((row) => Date.parse(row.at) >= Date.now() - 24 * 60 * 60 * 1000),
  skipped,
});

function table(now: Records, before: Records): string {
  const live = tally(now);
  const replays = tally(before);
  const lines = FORMS.map((form) => {
    const stage = approved(form.split(" ")) ? 1 : 2;
    const ran = live.get(form) as Tally;
    const again = replays.get(form) as Tally;
    return (
      `${form.padEnd(20)} stage ${stage}  live ${columns(ran, COUNTED)} | ` +
      `replay ${columns(again, COUNTED.slice(0, 5))} | ${toward(ran, again)}`
    );
  });
  lines.push(`handler failed: live ${failures(now)} | replay ${failures(before)}`);
  lines.push(
    ...lockWaits(now),
    ...NOTES,
    `skipped record lines: live ${now.skipped}, replay ${before.skipped}`,
  );
  return lines.join("\n") + "\n";
}

/** Python as the live bridge runs it, with the replayed call's folder and environment. */
function python(argv: readonly string[], cwd: string, env: NodeJS.ProcessEnv) {
  const done = spawnSync("python3", ["-I", bridge, "--cli", ...argv], {
    cwd,
    env,
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 60_000,
    maxBuffer: 16 * 1024 * 1024,
  });
  return done.status === null
    ? undefined
    : { code: done.status, stdout: done.stdout, stderr: done.stderr };
}

/**
 * Runs one earlier call through the `hybrid` comparison with a state folder of its own, removed
 * after: its record row (names only), if any, or `undefined` when the call is not one to compare.
 * Python runs only after the engine handled the call, so a form that would write never reaches it.
 */
async function replayed(argv: string[], cwd: string): Promise<{ row?: Row } | undefined> {
  const state = mkdtempSync(join(process.env.TMPDIR ?? "/tmp", "ao-replay-"));
  let comparable = false;
  try {
    const env = {
      ...process.env,
      AO_ENGINE: "hybrid",
      AO_ENGINE_SHADOW: "1",
      XDG_STATE_HOME: state,
    };
    if (due(env, argv, cwd, () => 0) !== "compare") return undefined;
    comparable = true;
    await runNodePorted(argv, {
      env,
      cwd,
      python: (all) => python(all, cwd, env),
      stdout: () => {},
      stderr: () => {},
    });
    const [row] = readRecords(env).records;
    return row === undefined || BY_DESIGN.has(row.defer) ? {} : { row };
  } catch {
    return comparable ? {} : undefined;
  } finally {
    rmSync(state, { recursive: true, force: true });
  }
}

/** The row of a comparable set that gave none, so that it stays unmatched. Names only. */
function unmatched([command = "", first = ""]: readonly string[]): string {
  const sub = FORMS.includes(`${command} ${first}`) ? first : undefined;
  const at = new Date().toISOString();
  return JSON.stringify({ v: 1, at, command, sub, flags: [], ms: 0 }) + "\n";
}

async function replayFile(input: string, dir: string): Promise<void> {
  const seen = new Set<string>();
  const kept: string[] = [];
  const different: number[] = [];
  let compared = 0;
  let skipped = 0;
  let repeated = 0;
  for (const [at, line] of readFileSync(input, "utf8").split("\n").entries()) {
    if (line === "") continue;
    const { argv, cwd } = JSON.parse(line) as { argv: string[]; cwd: string };
    const key = JSON.stringify([argv, cwd]);
    if (seen.has(key)) {
      repeated += 1;
      continue;
    }
    seen.add(key);
    const done = await replayed(argv, cwd);
    const row = done?.row;
    if (row === undefined) skipped += 1;
    else compared += 1;
    if (done !== undefined) kept.push(row ? JSON.stringify(row) + "\n" : unmatched(argv));
    if (row?.shadow === "different") different.push(at + 1);
  }
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  // The latest replay replaces the earlier one, so running it twice cannot count a call twice.
  writeFileSync(join(dir, REPLAYS), kept.join(""), { mode: 0o600 });
  process.stdout.write(
    `replayed ${compared} calls, skipped ${skipped} not comparable and ${repeated} repeated\n`,
  );
  if (different.length > 0)
    process.stdout.write(`different: input lines ${different.join(", ")}\n`);
}

const USAGE = "usage: [--replay FILE] [--since ISO-8601 time] [--released]";

function options(args: readonly string[]): {
  input?: string;
  since?: number;
  released?: boolean;
} {
  const found: { input?: string; since?: number; released?: boolean } = {};
  for (let at = 0; at < args.length; at += 1) {
    const flag = args[at];
    if (flag === "--released") {
      found.released = true;
      continue;
    }
    const value = args[at + 1];
    at += 1;
    if (value === undefined) throw new Error(USAGE);
    if (flag === "--replay") found.input = value;
    else if (flag === "--since" && value[4] === "-" && !Number.isNaN(Date.parse(value)))
      found.since = Date.parse(value);
    else throw new Error(USAGE);
  }
  return found;
}

function releasedReport(stats: readonly CommandDeferHealth[]): { text: string; failed: boolean } {
  const hasHandlerFailure = (item: CommandDeferHealth) => item.handlerFailed > 0;
  const lines = stats.map((item) => {
    const nativePct = item.total === 0 ? 100 : Math.round((item.answered / item.total) * 100);
    const otherPct = item.total === 0 ? 0 : Math.round((item.other / item.total) * 100);
    const top =
      item.topReasons
        .slice(0, 3)
        .map((entry) => `${entry.reason}=${entry.count}`)
        .join(", ") || "none";
    const status = [
      hasHandlerFailure(item) ? "HANDLER_FAILED" : "",
      item.degraded ? "DEGRADED" : "",
      item.otherBlind ? "OTHER_BLIND" : "",
    ]
      .filter(Boolean)
      .join(",");
    const rateNote = item.total < 5 ? ", informational" : "";
    return (
      `${item.command.padEnd(16)} native=${item.answered}/${item.total} (${nativePct}%${rateNote})` +
      `  total=${item.total}` +
      `  other=${item.other}/${item.total} (${otherPct}%)` +
      `  failed=${item.handlerFailed}  top=${top}` +
      (status === "" ? "  ok" : `  ${status}`)
    );
  });
  const next = "action: run node engine/tooling/shadow-counts.ts --released after the fix\n";
  const advisory = formatDeferHealth(stats);
  const triggered = stats.some(
    (item) => hasHandlerFailure(item) || item.degraded || item.otherBlind,
  );
  return {
    text:
      (lines.length === 0 ? "no released engine-calls records found\n" : lines.join("\n") + "\n") +
      advisory +
      (triggered ? next : ""),
    failed: triggered,
  };
}

const { input, since, released } = options(process.argv.slice(2));
const dir = recordDir(process.env);
if (dir === undefined) throw new Error("set HOME or XDG_STATE_HOME to an absolute path");
if (released === true) {
  const report = releasedReport(readDeferHealth(process.env));
  const waits = lockWaits(lastDay(readRecords(process.env)));
  process.stdout.write(report.text + waits.map((line) => line + "\n").join(""));
  if (report.failed) process.exitCode = 1;
} else {
  if (input !== undefined) await replayFile(input, dir);
  const kept = join(dir, REPLAYS);
  const before = existsSync(kept) ? readRows(kept) : { records: [], skipped: 0 };
  const recent = ({ records, skipped }: Records): Records => ({
    records: since === undefined ? records : records.filter((row) => Date.parse(row.at) >= since),
    skipped,
  });
  if (since !== undefined)
    process.stdout.write(`records older than ${new Date(since).toISOString()} are ignored\n`);
  process.stdout.write(table(recent(readRecords(process.env)), recent(before)));
}
