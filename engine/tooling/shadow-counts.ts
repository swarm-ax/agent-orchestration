/**
 * Progress of the shadow comparison toward the cutover thresholds (#618), per compared form, for a
 * maintainer: `node tooling/shadow-counts.ts [--replay FILE]`. Live rows come from the local record;
 * `--replay` compares earlier calls (`{"argv":[...],"cwd":"..."}` per line) offline first. The two
 * are never added into one column, and only names are read, written or printed (README.md).
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";

import { bridge } from "../src/dispatcher.ts";
import { readRecords, readRows, recordDir } from "../src/slice-router/record.ts";
import { due } from "../src/slice-router/shadow.ts";
import { approved } from "../src/slice-router/stages.ts";
import { runNodePorted } from "../src/slice-router/wire-node.ts";

const FORMS = ["classify", "policy", "plan-check", "operator-turn status", "item ready", "history"];
const THRESHOLD = { 1: 50, 2: 300 } as const;
const COUNTED = ["same", "different", "unstable", "defer", "paused", "sampled-out"] as const;
const REPLAYS = "engine-shadow-replays.jsonl";

type Tally = Record<(typeof COUNTED)[number], number>;

/** Python's answers by design, so not engine defers. */
const BY_DESIGN: ReadonlySet<unknown> = new Set(["stage not approved", "form not proven"]);

type Records = ReturnType<typeof readRecords>;
type Row = Records["records"][number];

/** The counted outcomes of each listed form. */
function tally({ records: rows }: Records): Map<string, Tally> {
  const forms = new Map<string, Tally>();
  for (const form of FORMS)
    forms.set(form, Object.fromEntries(COUNTED.map((name) => [name, 0])) as Tally);
  for (const row of rows) {
    const sub = typeof row.sub === "string" ? ` ${row.sub}` : "";
    const counts = forms.get(`${row.command}${sub}`);
    if (counts === undefined) continue;
    for (const name of COUNTED) if (row.shadow === name) counts[name] += 1;
    if (row.defer !== undefined && !BY_DESIGN.has(row.defer)) counts.defer += 1;
  }
  return forms;
}

const columns = (counts: Tally, names: readonly (typeof COUNTED)[number][]) =>
  names.map((name) => `${name}=${counts[name]}`).join(" ");

/** Stage 1 may include replays; whether stage 2 may is undecided, so it gets no sum. */
function toward(stage: 1 | 2, live: number, replay: number, different: number): string {
  if (different > 0) return `toward ${THRESHOLD[stage]}: blocked by ${different} different`;
  const count =
    stage === 1
      ? `${live + replay} (live ${live} + replay ${replay})`
      : `live ${live}; replay ${replay}, not summed`;
  return `toward ${THRESHOLD[stage]}: ${count}`;
}

function table(now: Records, before: Records): string {
  const live = tally(now);
  const replays = tally(before);
  const total = { live: 0, replay: 0, different: 0 };
  const lines = FORMS.map((form) => {
    const stage = approved(form.split(" ")) ? 1 : 2;
    const ran = live.get(form) as Tally;
    const again = replays.get(form) as Tally;
    if (stage === 2) {
      total.live += ran.same;
      total.replay += again.same;
      total.different += ran.different + again.different;
    }
    return (
      `${form.padEnd(20)} stage ${stage}  live ${columns(ran, COUNTED)} | ` +
      `replay ${columns(again, COUNTED.slice(0, 4))} | ${toward(stage, ran.same, again.same, ran.different + again.different)}`
    );
  });
  lines.push(`stage 2 total        ${toward(2, total.live, total.replay, total.different)}`);
  lines.push(`skipped record lines: live ${now.skipped}, replay ${before.skipped}`);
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
 * after: its record row (names only), or `undefined` when the call is not one to compare. Python
 * runs only after the engine handled the call, so a form that would write never reaches it.
 */
async function replayed(argv: string[], cwd: string): Promise<Row | undefined> {
  const state = mkdtempSync(join(tmpdir(), "ao-replay-"));
  try {
    const env = {
      ...process.env,
      AO_ENGINE: "hybrid",
      AO_ENGINE_SHADOW: "1",
      XDG_STATE_HOME: state,
    };
    if (due(env, argv, cwd, () => 0) !== "compare") return undefined;
    await runNodePorted(argv, {
      env,
      cwd,
      python: (all) => python(all, cwd, env),
      stdout: () => {},
      stderr: () => {},
    });
    return readRecords(env).records[0];
  } catch {
    return undefined;
  } finally {
    rmSync(state, { recursive: true, force: true });
  }
}

async function replayFile(input: string, dir: string): Promise<void> {
  const seen = new Set<string>();
  const kept: string[] = [];
  const different: number[] = [];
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
    const row = await replayed(argv, cwd);
    if (row === undefined || BY_DESIGN.has(row.defer)) skipped += 1;
    else kept.push(JSON.stringify(row) + "\n");
    if (row?.shadow === "different") different.push(at + 1);
  }
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  // The latest replay replaces the earlier one, so running it twice cannot count a call twice.
  writeFileSync(join(dir, REPLAYS), kept.join(""), { mode: 0o600 });
  process.stdout.write(
    `replayed ${kept.length} calls, skipped ${skipped} not comparable and ${repeated} repeated\n`,
  );
  if (different.length > 0)
    process.stdout.write(`different: input lines ${different.join(", ")}\n`);
}

const [flag, input] = process.argv.slice(2);
const dir = recordDir(process.env);
if (dir === undefined) throw new Error("set HOME or XDG_STATE_HOME to an absolute path");
if (flag !== undefined) {
  if (flag !== "--replay" || input === undefined) throw new Error("usage: [--replay FILE]");
  await replayFile(input, dir);
}
const kept = join(dir, REPLAYS);
const before = existsSync(kept) ? readRows(kept) : { records: [], skipped: 0 };
process.stdout.write(table(readRecords(process.env), before));
