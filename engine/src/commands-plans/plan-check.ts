import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";
import { resolve } from "node:path";

import { headingOf, ownerNeeds, splitLines, stateSpan, unfenced } from "./plan-table.ts";
import {
  absent,
  deferNow,
  guarded,
  handled,
  isAscii,
  isPrintable,
  readArgs,
  trimEnd,
  type PlanCommandResult,
  type PlansEnv,
} from "./types.ts";

// `plan-check <plan.md>`: a read-only report on one plan file. Deferred: `--multi-item`,
// `--max-lines`, `--max-kb`, `--plans-dir`, `--assets`, a plan that is not printable ASCII (Python's Unicode tables decide
// there), an Items row the oracle would warn about, and an unreadable plan for any reason other
// than a clean ENOENT.
const LINE_MAX = 350;
const MAX_LINES = 150;
const MAX_KB = 40;
const MAX_PLAN_BYTES = 4 * 1024 * 1024;

/** `_safe_path`: `~`-relative under the home folder, else the last segment. */
function safePath(env: PlansEnv, plan: string): string {
  const full = resolve(env.cwd, plan);
  const home = trimEnd(env.home, "/");
  if (full === home || full.startsWith(home + "/")) return "~" + full.slice(home.length);
  const last = trimEnd(full, "/").split("/").pop() ?? "";
  return last === "" ? "?" : last;
}

function unreadable(env: PlansEnv, plan: string): PlanCommandResult {
  const path = safePath(env, plan);
  if (path.length > 120) deferNow("a long path is cut with an ellipsis");
  return handled(1, [
    `error: plan file ${path} is not readable`,
    "action: rebuild the plan file from the orchestrator's state summary (self-healing rule), then rerun plan-check",
  ]);
}

/** The first largest level-1/2 section, by bytes, as `_plan_check` names the bulk of a big file. */
function bulkSection(lines: readonly string[]) {
  const sizes = new Map<string, number>();
  let current = "(top)";
  for (const line of lines) {
    const head = headingOf(line);
    if (head !== undefined && head.level <= 2) current = head.text;
    sizes.set(current, (sizes.get(current) ?? 0) + line.length + 1);
  }
  let bulk = "";
  let most = -1;
  for (const [key, size] of sizes) if (size > most) [bulk, most] = [key, size];
  const isState = trimEnd(bulk.toLowerCase(), ":") === "current state";
  return { bulk, isState, kb: Math.floor((most + 1023) / 1024) };
}

/** `re.sub(r"(\.md)?$", ".log.md", basename, count=1)`, shortened to `<slug>.log.md` past 60. */
function logNameOf(plan: string): string {
  const base = plan.slice(plan.lastIndexOf("/") + 1);
  const logged = (base.endsWith(".md") ? base.slice(0, -3) : base) + ".log.md";
  return logged.length <= 60 ? logged : "<slug>.log.md";
}

function report(data: Buffer, plan: string): PlanCommandResult {
  const lines = splitLines(data.toString("latin1"));
  const plain = unfenced(lines);
  const span = stateSpan(plain);
  const section = span === undefined ? undefined : span[1] - span[0];
  const kb = Math.floor((data.length + 1023) / 1024);
  const { bulk, isState, kb: bulkKb } = bulkSection(lines);
  const logName = logNameOf(plan);
  const output = [
    `plan: ${lines.length} lines, ${kb} KB; current state: ${section === undefined ? "missing" : section + " lines"}`,
  ];
  const warns: string[] = [];
  const fixes: string[] = [];
  if (section === undefined) {
    warns.push('no "Current state" section');
    fixes.push(`add a "## Current state" section (at most ${MAX_LINES} lines) rewritten in place`);
  } else if (section > MAX_LINES) {
    warns.push(`current state ${section} lines > ${MAX_LINES}`);
    fixes.push(`rewrite "Current state" in place (at most ${MAX_LINES} lines)`);
  }
  const big = kb > MAX_KB;
  if (big && (bulk.length > 40 || bulk === "")) deferNow("the oracle cuts or omits the heading");
  if (big) warns.push(`file ${kb} KB > ${MAX_KB} KB (largest section: ${bulk}, ${bulkKb} KB)`);
  else if (fixes.length > 0) fixes.push(`move history to ${logName}`);
  const rows = ownerNeeds(plain, span);
  if (rows?.includes(null) === true) deferNow("an Items row the oracle warns about");
  if (rows !== undefined)
    output.push(`items: ${rows.length} row(s), ${rows.filter(Boolean).length} need the owner`);
  output.push(...warns.map((warn) => "warn: " + warn));
  if (fixes.length === 0 && !big)
    return handled(0, [
      ...output,
      `action: ok; keep rewriting "Current state" in place and append history to ${logName}`,
    ]);
  const bound = `bring the file under ${MAX_KB} KB: `;
  if (big)
    fixes.push(
      isState
        ? `${bound}summarize "Current state" fields and link bulky values from files (history: ${logName})`
        : `${bound}move long briefs or history out of ${bulk} into files linked from the plan (history: ${logName})`,
    );
  const text = `${fixes.join("; ")} (references/supervision.md "Durable orchestration state"), then rerun plan-check`;
  if (big && !isState && "action: ".length + text.length > LINE_MAX)
    deferNow("a long action line is cut with an ellipsis");
  return handled(0, [...output, "action: " + text]);
}

/**
 * The plan's bytes, or `undefined` for a clean ENOENT. The open never blocks (a FIFO opens at once)
 * and only a plain file within `MAX_PLAN_BYTES` is read, so no plan can hang or exhaust the caller.
 */
function readPlan(file: string): Buffer | undefined {
  let fd: number;
  try {
    fd = openSync(file, constants.O_RDONLY | constants.O_NONBLOCK);
  } catch {
    if (!absent(file)) deferNow("plan unreadable for a reason other than absence");
    return undefined;
  }
  try {
    const info = fstatSync(fd);
    if (!info.isFile() || info.size > MAX_PLAN_BYTES)
      deferNow("plan is not a plain file of sane size");
    const buffer = Buffer.alloc(info.size + 1);
    if (readSync(fd, buffer, 0, buffer.length, null) !== info.size)
      deferNow("plan changed or read short");
    return buffer.subarray(0, info.size);
  } finally {
    closeSync(fd);
  }
}

export function runPlanCheck(argv: readonly string[], env: PlansEnv): PlanCommandResult {
  return guarded(() => {
    const args = readArgs(argv, [], ["--full"], true);
    const plan = args.positionals[0];
    if (args.positionals.length !== 1 || plan === undefined) deferNow("argparse decides");
    const odd = plan === "" || plan.startsWith("~") || plan.startsWith("//") || plan.endsWith("/");
    if (odd || !isPrintable(plan) || !isAscii(env.home) || !env.home.startsWith("/"))
      deferNow("path spelling needs Python");
    const file = plan.startsWith("/") ? plan : `${env.cwd}/${plan}`;
    const data = readPlan(file);
    if (data === undefined) return unreadable(env, plan);
    if (data.some((byte) => byte > 0x7f)) deferNow("non-ASCII plan");
    return report(data, plan);
  });
}
