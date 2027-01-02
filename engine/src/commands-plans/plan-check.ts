import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  realpathSync,
} from "node:fs";
import { dirname, resolve } from "node:path";

import { opaqueText, printable, pyPrintable, utf8Io } from "../host/text.ts";
import { pythonRegex } from "../parity/regex.ts";
import { parseTable } from "../plan-catalog/boundary.ts";
import { parseReceipts } from "../plan-catalog/receipts.ts";
import { headingOf, ownerNeeds, splitLines, stateSpan, unfenced } from "./plan-table.ts";
import {
  absent,
  deferNow,
  flagValue,
  guarded,
  isAscii,
  isPrintable,
  pyStrip,
  readArgs,
  trimEnd,
  type PlanCommandResult,
  type PlansEnv,
} from "./types.ts";

// `plan-check <plan.md>`: a read-only report on one plan file. Deferred: argparse spellings (and
// bounds that are not plain digits), a path that needs `expanduser`, `~` or `..` directory
// flags, text outside the host's opaque set, and file read failures other than a clean ENOENT.
const LINE_MAX = 350;
const MAX_LINES = 150;
const MAX_KB = 40;
const MAX_PLAN_BYTES = 4 * 1024 * 1024;
const CAP = 10;
const digits = pythonRegex(String.raw`^[\t-\r ]*[+-]?[0-9](?:_?[0-9]){0,8}[\t-\r ]*\Z`);
const escaped = pythonRegex(String.raw`\\([\\|])`);

const pipe = pythonRegex(String.raw`(?<!\\)((?:\\\\)*)\|`);
const separator = pythonRegex("^:?-+:?$");
const ownerAnswer = pythonRegex(String.raw`^(?:no|yes\s*:\s*\S.*)$`, "i");
const itemId = pythonRegex("^[A-Za-z0-9][A-Za-z0-9._-]*$");
/** `_ITEM_COLS` up to the columns a row's name needs, in the order Python claims them. */
const COLUMNS = [
  ["owner", pythonRegex(String.raw`\b(?:needs owner)\b`)],
  ["id", pythonRegex(String.raw`\b(?:^(?:id|item id)$)\b`)],
  ["item", pythonRegex(String.raw`\b(?:item|program|work)\b`)],
  ["what", pythonRegex(String.raw`\b(?:what|change)\b`)],
] as const;

type Options = { full: boolean; multi: boolean; maxLines: number; maxKb: number; root: string };
type Row = { id: string; name: string; problem: "shifted" | "owner" | undefined };
type Table = { hasId: boolean; rows: Row[] };
type Locale = NonNullable<PlansEnv["env"]>;

const handledAs = (exitCode: number, lines: readonly string[]): PlanCommandResult => ({
  status: "handled",
  exitCode,
  stdout: lines.map((line) => line + "\n").join(""),
  stderr: "",
});

/** `_shown`: at most `max` code points, the last one an ellipsis when cut. */
function shown(text: string, max: number): string {
  const points = Array.from(text);
  return points.length <= max ? text : points.slice(0, max - 1).join("") + "…";
}

function cells(line: string): string[] {
  const parts = pyStrip(line).split(pipe);
  const escapes = parts.filter((_, at) => at % 2 === 1);
  const joined = parts
    .filter((_, at) => at % 2 === 0)
    .map((text, at) => pyStrip(text + (escapes[at] ?? "")));
  return parts[0] === "" ? joined.slice(1, joined.length - Number(parts.at(-1) === "")) : joined;
}

/** `_cell_value`: splitting on the pattern keeps its capture, which is the substitution. */
const value = (cell: string | undefined): string => (cell ?? "").split(escaped).join("");

/** One Items row as `_items_layout` reads it: its ID, shown name and what the oracle warns about. */
function rowOf(parts: string[], width: number, columns: Map<string, number>): Row {
  const cell = (key: string): string => {
    const at = columns.get(key);
    return at === undefined ? "" : value(parts[at]);
  };
  const id = cell("id");
  const label = cell("item") || (columns.has("id") ? "" : value(parts[0]));
  const name = [label || id, cell("what")].filter(Boolean).join(" ");
  const wide = parts.length === width;
  const owner = cell("owner");
  let problem: Row["problem"];
  if (!wide || (!ownerAnswer.test(owner) && owner.startsWith("row has "))) problem = "shifted";
  else if (!ownerAnswer.test(owner)) problem = "owner";
  return { id, name, problem };
}

/** The table `ownerNeeds` counts, row by row. */
function itemsTable(lines: readonly string[], span: readonly [number, number]): Table | undefined {
  for (let at = span[0]; at < span[1]; at++) {
    const line = lines[at] ?? "";
    const head = pyStrip(line, false).startsWith("|") ? cells(line) : [];
    if (!head.some((col) => col.toLowerCase() === "needs owner")) continue;
    const columns = new Map<string, number>();
    const used = new Set<number>();
    for (const [key, pattern] of COLUMNS) {
      const index = head.findIndex((col, k) => !used.has(k) && pattern.test(col.toLowerCase()));
      if (index >= 0) columns.set(key, index);
      used.add(index);
    }
    const rows: Row[] = [];
    for (let next = at + 1; next < span[1]; next++) {
      const body = lines[next] ?? "";
      if (!pyStrip(body, false).startsWith("|")) break;
      const parts = cells(body);
      const rule = next === at + 1 && parts.length > 0;
      if (!rule || !parts.every((part) => separator.test(part)))
        rows.push(rowOf(parts, head.length, columns));
    }
    return { hasId: columns.has("id"), rows };
  }
  return undefined;
}

/** `_safe_path`: `~`-relative under the home folder, else the last segment. */
function safePath(env: PlansEnv, plan: string): string {
  const full = resolve(env.cwd, plan);
  const home = trimEnd(env.home, "/");
  if (full === home || full.startsWith(home + "/")) return "~" + full.slice(home.length);
  const last = trimEnd(full, "/").split("/").pop() ?? "";
  return last === "" ? "?" : last;
}

function unreadable(env: PlansEnv, plan: string): PlanCommandResult {
  const points = Array.from(safePath(env, plan));
  const path = points.length <= 120 ? points.join("") : "…" + points.slice(-119).join("");
  return handledAs(1, [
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
    sizes.set(current, (sizes.get(current) ?? 0) + Buffer.byteLength(line, "utf8") + 1);
  }
  let bulk = "";
  let most = -1;
  for (const [key, size] of Array.from(sizes)) if (size > most) [bulk, most] = [key, size];
  const isState = trimEnd(bulk.toLowerCase(), ":") === "current state";
  return { bulk, isState, kb: Math.floor((most + 1023) / 1024) };
}

/** `re.sub(r"(\.md)?$", ".log.md", basename, count=1)`, shortened to `<slug>.log.md` past 60. */
function logNameOf(plan: string): string {
  const base = plan.slice(plan.lastIndexOf("/") + 1);
  const logged = (base.endsWith(".md") ? base.slice(0, -3) : base) + ".log.md";
  return logged.length <= 60 ? logged : "<slug>.log.md";
}

/** `_plan_check --multi-item`: the refusal, or `undefined` when the plan can be on the board. */
function boardRefusal(file: string, root: string, table: Table | undefined): string | undefined {
  const name = file.slice(file.lastIndexOf("/") + 1);
  const listed = name.endsWith(".md") && !name.endsWith(".log.md");
  if (file.split("/").includes("..")) deferNow("a parent segment needs Python's realpath");
  if (!listed || dirname(realpathSync(file)) !== (absent(root) ? root : realpathSync(root)))
    return "move the plan to the top level of the board plans directory as <slug>.md, then rerun";
  if (table === undefined || table.rows.length === 0)
    return 'add an Items table with rows and an explicit ID column under "Current state", then rerun';
  const ids = table.rows.map((row) => row.id);
  if (!table.hasId || !ids.every((id) => itemId.test(id)) || new Set(ids).size !== ids.length)
    return "give every Items row a unique, explicit, stable ID, then rerun";
  return undefined;
}

type Advice = { warns: string[]; fixes: string[] };

function sectionAdvice(section: number | undefined, maxLines: number): Advice {
  if (section === undefined)
    return {
      warns: ['no "Current state" section'],
      fixes: [`add a "## Current state" section (at most ${maxLines} lines) rewritten in place`],
    };
  if (section <= maxLines) return { warns: [], fixes: [] };
  return {
    warns: [`current state ${section} lines > ${maxLines}`],
    fixes: [`rewrite "Current state" in place (at most ${maxLines} lines)`],
  };
}

function rowAdvice(table: Table | undefined, full: boolean): Advice {
  const out: Advice = { warns: [], fixes: [] };
  const named = (problem: Row["problem"]): string[] =>
    (table?.rows ?? [])
      .filter((row) => row.problem === problem)
      .map((row) => shown(row.name || "?", 40));
  const listed = (names: string[]): string =>
    (full || names.length <= CAP
      ? names
      : [...names.slice(0, CAP), `… ${names.length - CAP} more (rerun with --full)`]
    ).join(", ");
  const shifted = named("shifted");
  if (shifted.length > 0) {
    out.warns.push(
      `${shifted.length} Items row(s) whose cell count differs from the header: ${listed(shifted)}`,
    );
    out.fixes.push("give each Items row as many cells as its header (escape a literal | as \\|)");
  }
  const bad = named("owner");
  if (bad.length > 0) {
    out.warns.push(
      `${bad.length} Items row(s) without "no" or "yes: <decision>" in Needs owner: ${listed(bad)}`,
    );
    out.fixes.push('write each Needs owner cell as "no" or "yes: <decision>"');
  }
  return out;
}

function readSidecar(receiptPath: string): { text?: string; warn?: string; fix?: string } {
  let info: ReturnType<typeof lstatSync>;
  try {
    info = lstatSync(receiptPath, { throwIfNoEntry: false });
  } catch (error) {
    const why = error instanceof Error ? error.message : String(error);
    return {
      warn: `could not stat dispatch receipts (${why})`,
      fix: "restore as a readable regular JSON file",
    };
  }
  if (info === undefined) return {};
  if (!info.isFile())
    return { warn: "is not a regular file", fix: "restore as a readable regular JSON file" };
  let fd: number;
  try {
    fd = openSync(receiptPath, constants.O_RDONLY | constants.O_NONBLOCK);
  } catch (error) {
    const why = error instanceof Error ? error.message : String(error);
    return {
      warn: `could not be read: ${why}`,
      fix: "restore as a readable regular JSON file",
    };
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile())
      return { warn: "is not a regular file", fix: "restore as a readable regular JSON file" };
    if (stat.size > MAX_PLAN_BYTES)
      return {
        warn: `exceeds ${MAX_PLAN_BYTES} bytes`,
        fix: "shrink or repair the dispatch receipts file",
      };
    const buf = Buffer.alloc(stat.size + 1);
    const count = readSync(fd, buf, 0, buf.length, null);
    if (count !== stat.size)
      return { warn: "changed while being read", fix: "rerun plan-check once writes settle" };
    return { text: new TextDecoder("utf-8", { fatal: true }).decode(buf.subarray(0, count)) };
  } catch (error) {
    const why = error instanceof Error ? error.message : String(error);
    return { warn: `could not be read: ${why}`, fix: "restore or fix as valid UTF-8 JSON" };
  } finally {
    closeSync(fd);
  }
}

function itemIdsFromPlan(data: Buffer): Set<string> {
  try {
    const parsed = parseTable(data);
    return parsed === undefined ? new Set<string>() : new Set(parsed.rows.keys());
  } catch {
    try {
      const lenient = parseTable(data, true);
      return lenient === undefined ? new Set<string>() : new Set(lenient.rows.keys());
    } catch {
      return new Set<string>();
    }
  }
}

function orphanReceiptAdvice(data: Buffer, file: string, env: PlansEnv, plan: string): Advice {
  const receiptPath = file + ".dispatch.json";
  const receiptName = safePath(env, plan + ".dispatch.json");
  const sidecar = readSidecar(receiptPath);
  if (sidecar.warn !== undefined) {
    return {
      warns: [`dispatch receipts file ${receiptName} ${sidecar.warn}`],
      fixes: [`${sidecar.fix ?? "restore or fix"} (${receiptName})`],
    };
  }
  if (sidecar.text === undefined) return { warns: [], fixes: [] };
  let receipts: ReturnType<typeof parseReceipts>;
  try {
    receipts = parseReceipts(sidecar.text);
  } catch (error) {
    const why = error instanceof Error ? error.message : String(error);
    return {
      warns: [`dispatch receipts file ${receiptName} could not be read: ${why}`],
      fixes: [`restore or fix ${receiptName} as valid dispatch receipts JSON`],
    };
  }
  const known = itemIdsFromPlan(data);
  const out: Advice = { warns: [], fixes: [] };
  for (const key of receipts.keys()) {
    const record = receipts.get(key);
    if (record === undefined || record.retired !== undefined) continue;
    const item = typeof record.item === "string" ? record.item : "";
    if (item !== "" && known.has(item)) continue;
    const itemLabel = item === "" ? "<empty>" : item;
    out.warns.push(
      `orphan dispatch receipt ${key} references missing item ${itemLabel} in ${receiptName}`,
    );
    out.fixes.push(
      `restore item ${itemLabel} to the Items table or retire receipt ${key} in ${receiptName} (set "retired": "item closed" after confirming the item is done)`,
    );
  }
  return out;
}

/** The action of a plan with something to fix; a long heading is cut so the line stays in bounds. */
function repair(
  fixes: readonly string[],
  big: ReturnType<typeof bulkSection> | undefined,
  log: string,
  ref: string,
  maxKb: number,
): string {
  const decision = (name: string): string => {
    const parts = [...fixes];
    const bound = `bring the file under ${maxKb} KB: `;
    if (big !== undefined)
      parts.push(
        big.isState
          ? `${bound}summarize "Current state" fields and link bulky values from files (history: ${log})`
          : `${bound}move long briefs or history${name === "" ? "" : " out of " + name} into files linked from the plan (history: ${log})`,
      );
    return `${parts.join("; ")} (${ref}), then rerun plan-check`;
  };
  const name = shown(big?.bulk ?? "", 40);
  const text = decision(name);
  const over = Array.from("action: " + text).length - LINE_MAX;
  if (over <= 0 || name === "" || big?.isState === true) return text;
  const keep = Math.max(8, Array.from(name).length - over - 1);
  return decision(
    Array.from(big?.bulk ?? "")
      .slice(0, keep)
      .join("") + "…",
  );
}

function report(
  data: Buffer,
  file: string,
  plan: string,
  options: Options,
  locale: Locale,
  env: PlansEnv,
) {
  const lines = splitLines(printable(opaqueText(data, "plan"), locale));
  const plain = unfenced(lines);
  const span = stateSpan(plain);
  const table = span === undefined ? undefined : itemsTable(plain, span);
  const refused = options.multi ? boardRefusal(file, options.root, table) : undefined;
  if (refused !== undefined) return handledAs(1, ["action: " + refused]);
  const section = span === undefined ? undefined : span[1] - span[0];
  const kb = Math.floor((data.length + 1023) / 1024);
  const bulk = bulkSection(lines);
  const log = logNameOf(plan);
  const output = [
    `plan: ${lines.length} lines, ${kb} KB; current state: ${section === undefined ? "missing" : section + " lines"}`,
  ];
  const { warns, fixes } = sectionAdvice(section, options.maxLines);
  const big = kb > options.maxKb;
  if (big) {
    const largest =
      bulk.bulk === "" ? "" : ` (largest section: ${shown(bulk.bulk, 40)}, ${bulk.kb} KB)`;
    warns.push(`file ${kb} KB > ${options.maxKb} KB${largest}`);
  } else if (fixes.length > 0) fixes.push(`move history to ${log}`);
  const rows = ownerNeeds(plain, span);
  if (rows !== undefined)
    output.push(`items: ${rows.length} row(s), ${rows.filter(Boolean).length} need the owner`);
  const items = rowAdvice(table, options.full);
  const orphans = orphanReceiptAdvice(data, file, env, plan);
  output.push(...[...warns, ...items.warns, ...orphans.warns].map((warn) => "warn: " + warn));
  fixes.push(...items.fixes);
  if (fixes.length === 0 && !big) {
    const okAction =
      orphans.fixes.length === 0
        ? `ok; keep rewriting "Current state" in place and append history to ${log}`
        : `${orphans.fixes.join("; ")}, then rerun plan-check`;
    return handledAs(0, [...output, `action: ${okAction}`]);
  }
  const ref =
    items.warns.length > 0
      ? "references/supervision.md#items-table"
      : 'references/supervision.md "Durable orchestration state"';
  const next = repair(
    [...fixes, ...orphans.fixes],
    big ? bulk : undefined,
    log,
    ref,
    options.maxKb,
  );
  return handledAs(options.multi ? 1 : 0, [...output, "action: " + next]);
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
    return undefined;
  }
  try {
    const info = fstatSync(fd);
    if (info.isDirectory()) return undefined;
    if (!info.isFile() || info.size > MAX_PLAN_BYTES)
      deferNow("plan is not a plain file of sane size");
    const buffer = Buffer.alloc(info.size + 1);
    const count = readSync(fd, buffer, 0, buffer.length, null);
    return count === info.size ? buffer.subarray(0, count) : deferNow("plan changed or read short");
  } finally {
    closeSync(fd);
  }
}

function limitFlag(text: string | undefined, fallback: number): number {
  if (text === undefined) return fallback;
  if (!digits.test(text)) return deferNow("bound needs argparse");
  return Number(text.replaceAll("_", ""));
}

/** A directory flag as Python spells it; blank, `~`, `..` and non-ASCII spellings defer. */
function directory(text: string | undefined): string | undefined {
  if (text === undefined) return undefined;
  if (text.trim() === "" || text.startsWith("~") || !isPrintable(text)) deferNow("directory flag");
  if (text.startsWith("//") || text.split("/").includes("..")) deferNow("directory spelling");
  return text;
}

function optionsOf(args: ReturnType<typeof readArgs>, env: PlansEnv): Options {
  const assets = directory(flagValue(args, "--assets")) ?? env.assetsPath;
  const plans = directory(flagValue(args, "--plans-dir"));
  return {
    full: args.flags.has("--full"),
    multi: args.flags.has("--multi-item"),
    maxLines: limitFlag(flagValue(args, "--max-lines"), MAX_LINES),
    maxKb: limitFlag(flagValue(args, "--max-kb"), MAX_KB),
    root: resolve(env.cwd, plans ?? `${dirname(resolve(env.cwd, assets))}/plans`),
  };
}

export function runPlanCheck(argv: readonly string[], env: PlansEnv): PlanCommandResult {
  return guarded(() => {
    const locale = env.env ?? {};
    utf8Io(locale);
    const valued = ["--max-lines", "--max-kb", "--plans-dir", "--assets"];
    const args = readArgs(argv, valued, ["--full", "--multi-item"], true);
    const plan = args.positionals[0];
    if (args.positionals.length !== 1 || plan === undefined) deferNow("argparse decides");
    const odd = plan === "" || plan.startsWith("~") || plan.startsWith("//") || plan.endsWith("/");
    printable(plan, locale);
    if (odd || !pyPrintable(plan) || !isAscii(env.home) || !env.home.startsWith("/"))
      deferNow("path spelling needs Python");
    const options = optionsOf(args, env);
    const file = plan.startsWith("/") ? plan : `${env.cwd}/${plan}`;
    const data = readPlan(file);
    const result =
      data === undefined ? unreadable(env, plan) : report(data, file, plan, options, locale, env);
    if (result.status === "handled") printable(result.stdout, locale);
    return result;
  });
}
