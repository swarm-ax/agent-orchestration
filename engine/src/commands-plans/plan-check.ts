import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { pythonRegex } from "../parity/regex.ts";
import { headingOf, ownerNeeds, splitLines, stateSpan, unfenced } from "./plan-table.ts";
import {
  absent,
  deferNow,
  flagValue,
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
// `--plans-dir`, `--assets`, a plan that is not printable ASCII (Python's Unicode tables decide
// there), an Items row the oracle would warn about, and an unreadable plan for any reason other
// than a clean ENOENT.
const LINE_MAX = 350;
const digits = pythonRegex("^[0-9]{1,9}$");

type Limits = { lines: number; kb: number };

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

function report(data: Buffer, plan: string, limits: Limits): PlanCommandResult {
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
    fixes.push(
      `add a "## Current state" section (at most ${limits.lines} lines) rewritten in place`,
    );
  } else if (section > limits.lines) {
    warns.push(`current state ${section} lines > ${limits.lines}`);
    fixes.push(`rewrite "Current state" in place (at most ${limits.lines} lines)`);
  }
  const big = kb > limits.kb;
  if (big && (bulk.length > 40 || bulk === "")) deferNow("the oracle cuts or omits the heading");
  if (big) warns.push(`file ${kb} KB > ${limits.kb} KB (largest section: ${bulk}, ${bulkKb} KB)`);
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
  const bound = `bring the file under ${limits.kb} KB: `;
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

const count = (text: string | undefined, fallback: number): number => {
  if (text === undefined) return fallback;
  if (!digits.test(text)) deferNow("integer text needs argparse");
  return Number(text);
};

export function runPlanCheck(argv: readonly string[], env: PlansEnv): PlanCommandResult {
  return guarded(() => {
    const args = readArgs(argv, ["--max-lines", "--max-kb"], ["--full"], true);
    const plan = args.positionals[0];
    if (args.positionals.length !== 1 || plan === undefined) deferNow("argparse decides");
    const odd = plan === "" || plan.startsWith("~") || plan.startsWith("//") || plan.endsWith("/");
    if (odd || !isPrintable(plan) || !isAscii(env.home) || !env.home.startsWith("/"))
      deferNow("path spelling needs Python");
    const limits = {
      lines: count(flagValue(args, "--max-lines"), 150),
      kb: count(flagValue(args, "--max-kb"), 40),
    };
    const file = plan.startsWith("/") ? plan : `${env.cwd}/${plan}`;
    let data: Buffer;
    try {
      data = readFileSync(file);
    } catch {
      if (!absent(file)) deferNow("plan unreadable for a reason other than absence");
      return unreadable(env, plan);
    }
    if (data.some((byte) => byte > 0x7f)) deferNow("non-ASCII plan");
    return report(data, plan, limits);
  });
}
