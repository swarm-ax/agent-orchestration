import { lstatSync, readdirSync, realpathSync, statSync } from "node:fs";
import { dirname, join } from "node:path";

import type { AssetsLoad } from "../../core/assets.ts";
import { pythonRegex } from "../../parity/regex.ts";
import {
  cells as tableCells,
  currentHeading,
  decode,
  endMarker,
  itemId,
  parseTable,
  startMarker,
  visiblePlanLines,
  type Table,
} from "../../plan-catalog/boundary.ts";
import { readReceipts } from "../../plan-catalog/receipts.ts";
import { stateKind, type StatePrefixes } from "../../plan-catalog/states.ts";
import { aliasRepo, repoAliases, type Aliases } from "../landing/identity.ts";
import { proseLines } from "./ownership-prose.ts";
import { bytes, locators, planPrefixes, text, type Claim, type Row } from "./ownership-source.ts";

const repoHeader = pythonRegex(
  String.raw`^[ \t]*(?:[-*] )?(?:repo|repository|forge repo):[ \t]*(.*)$`,
  "gimu",
);
const pullUrl = pythonRegex(
  String.raw`https?://([^/]+)/(.+?)/(?:pull|-/merge_requests)/([1-9]\d*)\b`,
);
const forgeUrl = pythonRegex(
  String.raw`https?://([^/\s]+)/([^\s)\]|,]+?)/(?:pull|issues|-/issues|-/merge_requests)/[1-9]\d*`,
  "g",
);
const receiptSuffix = ".dispatch.json";
const nextFailure = "\nownership: plans: ";
// Indented code: its `Repo:` lines, links and markers are examples.
const indented = pythonRegex(String.raw`^(?: {4}| {0,3}\t)`);
// A marker comment on its own line, even a malformed one; prose quotes and code blocks are not.
const standaloneMarker = pythonRegex(String.raw`^ {0,3}<!--\s*orch:items\b`);
function belongs(value: unknown, repo: string): boolean {
  if (!text(value)) return true;
  const name = value
    .toLowerCase()
    .replace(pythonRegex(String.raw`^https?://|(?:\.git)?/\Z|\.git\Z`, "g"), "");
  const parts = repo.toLowerCase().split("/");
  return [repo.toLowerCase(), parts.slice(1).join("/"), parts.at(-1)].includes(name);
}
const repoSuffix = pythonRegex(String.raw`(?:\.git)?/+\Z|\.git\Z`);
export function repoMatcher(repository: string, aliases: Aliases): (value: unknown) => boolean {
  const repo = repository.replace(repoSuffix, "");
  const target = aliasRepo(repo, aliases) ?? repo;
  return (value) => {
    if (!text(value)) return true;
    const named = value.replace(repoSuffix, "");
    if (belongs(named, repo)) return true;
    const resolved = aliasRepo(named, aliases);
    return (
      belongs(resolved, repo) || resolved === target || (target !== repo && belongs(target, named))
    );
  };
}
export const located = (rows: Row[]): Row[] =>
  rows.filter(({ path, admin_dir, branch, pr }) =>
    [path, admin_dir, branch, pr].some((value) => value !== undefined),
  );
export const activeClaims = (rows: Row[], id: string, repo: string): Claim[] =>
  rows.flatMap((row) => locators(row, id, "active", repo));
export const reason = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);
export const note = (message: string): boolean => process.stderr.write(`ownership: ${message}\n`);
const repoToken = pythonRegex(
  String.raw`^(?:(?:https?|ssh|git)://(?:[^/@\s]+@)?|[^@/\s]+@)?([a-z0-9._-]+(?:(?:/|:)[a-z0-9][a-z0-9._-]*)*)/?\Z`,
  "i",
);
const headerSuffix = pythonRegex(String.raw`(?:[.;]|[ \t]+\((?:public|private)\))+\Z`, "i");
function planRepoMatches(raw: string, matches: (named: string) => boolean): boolean {
  const names = raw.split(",").map((value) => {
    const token = value.trim().replace(headerSuffix, "").trim();
    const unquoted = token.startsWith("`") && token.endsWith("`") ? token.slice(1, -1) : token;
    const [, name] = repoToken.exec(unquoted) ?? [];
    if (!text(name)) throw new Error("invalid plan repository");
    return unquoted.includes("://") ? name : name.replace(":", "/");
  });
  return names.some(matches);
}
/** Whether the plan's `Repo:` lines name this repository; `undefined` without any such line. */
function namesThisRepo(
  visible: string[],
  matches: (named: string) => boolean,
): boolean | undefined {
  const table = visible.findIndex((line) => line.trimStart().startsWith("|"));
  const headers = (lines: string[]) =>
    [...lines.join("\n").matchAll(repoHeader)].map((found) => found[1] ?? "");
  const top = headers(table < 0 ? visible : visible.slice(0, table));
  if (top.length > 0) {
    const named = top.map((raw) => planRepoMatches(raw, matches));
    if (!named.includes(true)) return false;
    if (top.length > 1) throw new Error("ambiguous plan repository");
    return true;
  }
  // A late line may be prose: one that names no repository says nothing.
  const late = headers(visible).flatMap((raw) => {
    try {
      return [planRepoMatches(raw, matches)];
    } catch {
      return [];
    }
  });
  return late.length === 0 ? undefined : late.includes(true);
}
/**
 * A plan's bytes; a link is followed only between this user's own entries.
 * @public
 */
export function planBytes(path: string, uid = process.getuid?.()): Buffer {
  const link = lstatSync(path);
  if (!link.isSymbolicLink()) return bytes(path);
  const target = realpathSync(path);
  const file = statSync(target);
  if (link.uid !== uid || file.uid !== uid || !file.isFile() || (file.mode & 0o022) !== 0)
    throw new Error("unsafe plan symlink: need this user's link to their unshared regular file");
  return bytes(target);
}
/** The first line whose prefix of the plan already fails the same way. */
function tableLine(plan: string, failure: string): number {
  const lines = plan.split("\n");
  const found = lines.findIndex((_, i) => {
    try {
      parseTable(Buffer.from(lines.slice(0, i + 1).join("\n")));
      return false;
    } catch (error) {
      return reason(error) === failure;
    }
  });
  return found + 1 || 1;
}
type RowFailure = { line: number; message: string };
type ItemRow = { id: string; cells: string[]; line?: number };
/**
 * Every data row the strict reader would refuse, not only the first, and every row of the header's
 * width, which the lenient table drops when its ID repeats.
 */
function rowFailures({ source, start, end, columns }: Table) {
  const at = columns.findIndex(({ key }) => key === "id");
  const lines = source.slice(start, end).split("\n");
  const header = lines.findIndex((row) => row.trimStart().startsWith("|"));
  const first = source.slice(0, start).split("\n").length + header + 2;
  const seen = new Set<string>();
  const failures: RowFailure[] = [];
  const rows: ItemRow[] = [];
  for (const [i, raw] of lines.slice(header + 2).entries()) {
    if (!raw.trimStart().startsWith("|")) break;
    const row = tableCells(raw);
    const id = decode(row[at] ?? "");
    let message: string | undefined;
    if (row.length !== columns.length) message = "row width differs from header";
    else if (!itemId.test(id)) message = `invalid item ID ${JSON.stringify(id)}`;
    else if (seen.has(id)) message = `duplicate item ID ${id}`;
    if (row.length === columns.length) {
      seen.add(id);
      rows.push({ id, cells: row, line: first + i });
    }
    if (message !== undefined)
      failures.push({ line: first + i, message: `Invalid Items table: ${message}` });
  }
  return { bad: failures, rows };
}
/** The table, its rows and every bad one; throws when the table itself cannot be read. */
function readTable(
  path: string,
  input: Buffer,
): { table?: Table; bad: RowFailure[]; rows?: ItemRow[] } {
  try {
    const table = parseTable(input);
    return table === undefined ? { bad: [] } : { table, bad: [] };
  } catch (error) {
    let lenient: Table | undefined;
    try {
      lenient = parseTable(input, true);
    } catch {
      lenient = undefined;
    }
    if (lenient !== undefined) {
      const found = rowFailures(lenient);
      if (found.bad.length > 0) return { table: lenient, ...found };
    }
    const line = tableLine(input.toString("utf8"), reason(error));
    throw new Error(`${path}:${line}: ${reason(error)}`);
  }
}
/** The 1-based line of an item's row, searched from the Items table's first data row. */
function itemLine({ source, start, columns }: Table, id: string): number {
  const at = columns.findIndex(({ key }) => key === "id");
  const first = source.slice(0, start).split("\n").length + 1;
  const found = source
    .split("\n")
    .findIndex((row, i) => i >= first && decode(tableCells(row)[at] ?? "") === id);
  return found + 1 || 1;
}
/** What only the caller knows: this checkout's names, and a valid export's session IDs. */
export type OrphanThreadDiagnostic = { missing: string; changed: string; unverified: string };
export type PlanHost = {
  mentions: (content: string) => boolean;
  ids: ReadonlySet<string> | undefined;
  request?: Set<string>;
  /** Every thread an unlocated active item names, listed or not. */
  named: Set<string>;
  /** Orphan receipt diagnostics keyed by delegated thread for pass-2 failures. */
  orphanThreads?: Map<string, OrphanThreadDiagnostic[]>;
};
type PlanContext = PlanHost & {
  repo: string;
  prefixes: StatePrefixes;
  matches: (named: string) => boolean;
};
/** Where a plan without `Repo:` belongs, from its links: `elsewhere` only if nothing names us. */
function attribution(
  plan: string,
  receipts: string,
  { matches, mentions }: PlanContext,
): "here" | "elsewhere" | "ambiguous" {
  const links = (content: string) =>
    [...content.matchAll(forgeUrl)].map(([, host, project]) => `${host}/${project}`);
  if (!links(`${plan}\n${receipts}`).some((link) => !matches(link))) return "here";
  // Code examples neither move a plan here nor out of here: only its prose and receipts do.
  const prose = proseLines(plan).join("\n");
  const named = `${prose}\n${receipts}`;
  const elsewhere = links(prose).length > 0 && !links(named).some(matches) && !mentions(named);
  return elsewhere ? "elsewhere" : "ambiguous";
}
// Open work that nobody is running yet: it has no checkout to protect.
const idle = new Set(["pending", "blocked", "needs-owner"]);
function planFile(path: string, context: PlanContext): Claim[] {
  const { matches } = context;
  const input = planBytes(path);
  const receipt = lstatSync(path + receiptSuffix, { throwIfNoEntry: false });
  const plan = new TextDecoder("utf-8", { fatal: true }).decode(input);
  const visible = visiblePlanLines(plan);
  const prose = visible.filter((line) => !indented.test(line));
  const current = visible.some((line) => currentHeading.test(line));
  const marked = () =>
    prose.some(
      (line) => standaloneMarker.test(line) || [startMarker, endMarker].includes(line.trim()),
    );
  // A note or report: without the section or a marker line it cannot hold an Items table.
  if (!current && receipt === undefined && !marked()) return [];
  const named = namesThisRepo(prose, matches);
  if (named === false) return [];
  if (named === true) return itemClaims(path, input, current, context);
  const receipts = receipt?.isFile() === true ? bytes(path + receiptSuffix).toString("utf8") : "";
  const where = attribution(plan, receipts, context);
  if (where === "elsewhere") {
    note(`plans: skipped another repository's plan ${path}`);
    return [];
  }
  const action = `action: add a \`Repo:\` line above the first table of ${path}`;
  try {
    const claims = itemClaims(path, input, current, context);
    if (where === "ambiguous") note(`plans: ${path}: counted, its links are mixed; ${action}`);
    return claims;
  } catch (error) {
    if (where === "here") throw error;
    if (reason(error).includes("action:")) {
      note(`plans: ${path}: counted, its links are mixed; ${action}`);
      throw error;
    }
    throw new Error(`${reason(error)}; ${action}`);
  }
}
/** An active item without a locator: the export decides if it lists all of its threads; one
 * that names none only keeps unclaimed checkouts protected. */
function unlocated(
  { at, path, id }: { at: string; path: string; id: string },
  named: string[],
  { ids: listed, request, named: threadsNamed }: PlanHost,
): void {
  const threads = [...new Set(named.map((thread) => thread.trim()))].filter(
    (thread) => thread !== "",
  );
  const missing = `active item ${id} has no ownership locator`;
  if (threads.length === 0) {
    note(`note: plans: ${at}: ${missing} and no thread; unclaimed checkouts stay protected`);
    return;
  }
  for (const thread of threads) threadsNamed.add(thread);
  const unlisted = threads.filter((thread) => listed?.has(thread) !== true);
  if (unlisted.length === 0) {
    note(`plans: ${at}: ${missing}; the sessions export decides for its threads`);
    return;
  }
  if (request !== undefined) {
    for (const thread of unlisted) request.add(thread);
    return;
  }
  const without = `thread ${unlisted.join(", ")} is not in ${listed === undefined ? "a valid" : "the"} sessions export`;
  throw new Error(
    `${missing} and ${without}; action: add a Branch or path to item ${id} in ${path}, ` +
      "or list its thread in Threads and pass a current --sessions-file that has it",
  );
}
function stripSingleRepoSuffix(value: string): string {
  // Single-pass O(n) trailing slash strip, then at most one ".git" suffix
  // (matches repository() in ownership-source.ts:163).
  let end = value.length;
  while (end > 0 && value.charCodeAt(end - 1) === 47 /* '/' */) end--;
  let stripped = end === value.length ? value : value.slice(0, end);
  if (stripped.endsWith(".git")) stripped = stripped.slice(0, -4);
  return stripped;
}

function repoFieldMatches(value: unknown, matches: (named: string) => boolean): boolean {
  if (!text(value) || value.trim() === "") return false;
  let candidate = value;
  const lower = candidate.toLowerCase();
  if (lower.startsWith("https://")) candidate = candidate.slice(8);
  else if (lower.startsWith("http://")) candidate = candidate.slice(7);
  const normalized = stripSingleRepoSuffix(candidate);
  if (!text(normalized) || normalized.trim() === "") return false;
  if (normalized === ".git" || normalized.endsWith(".git") || normalized.endsWith("/.git"))
    return false;
  if (stripSingleRepoSuffix(normalized) !== normalized) return false;
  return matches(normalized);
}

function checkOrphanReceipt(
  path: string,
  key: string,
  record: Record<string, unknown>,
  context: PlanContext,
): void {
  const receiptFile = `${path}${receiptSuffix}`;
  const item = record.item;
  const itemLabel = text(item) ? item : "<empty>";
  const remediation = `action: restore item ${itemLabel} to ${path} or retire receipt ${key} in ${receiptFile} (set "retired": "item closed" after confirming the item is done), then rerun orch worktrees ownership`;
  const fail = (why: string) =>
    new Error(
      `receipt ${key} in ${receiptFile} references missing item ${itemLabel}: ${why}; ${remediation}`,
    );
  if (!text(item)) throw fail("receipt item is missing or empty");
  if (
    [record.path, record.admin_dir, record.branch, record.pr].some((value) => value !== undefined)
  )
    throw fail("receipt carries its own ownership locator");
  if (Object.hasOwn(record, "repo") && !repoFieldMatches(record.repo, context.matches))
    throw fail("receipt repo does not match this repository or is empty");
  const thread = record.thread;
  if (!text(thread) || thread !== thread.trim() || thread.startsWith("--"))
    throw fail("receipt has no valid thread ID");
  if (context.ids === undefined) throw fail("no valid sessions export is available");
  context.named.add(thread);
  const missingMsg = fail(`thread ${thread} is not in the sessions export`).message;
  const changedMsg = fail(`thread ${thread} changed between sessions observations`).message;
  const unverifiedMsg = fail(
    `thread ${thread} could not be verified because the sessions export is incomplete`,
  ).message;
  const prior = context.orphanThreads?.get(thread);
  if (prior !== undefined)
    prior.push({ missing: missingMsg, changed: changedMsg, unverified: unverifiedMsg });
  else
    context.orphanThreads?.set(thread, [
      { missing: missingMsg, changed: changedMsg, unverified: unverifiedMsg },
    ]);
  if (!context.ids.has(thread)) {
    if (context.request !== undefined) {
      context.request.add(thread);
      note(
        `note: plans: ${path}:1: orphan receipt ${key} for missing item ${itemLabel} requested thread ${thread} from sessions export; ${remediation}`,
      );
      return;
    }
    throw new Error(missingMsg);
  }
  note(
    `note: plans: ${path}:1: orphan receipt ${key} for missing item ${itemLabel} delegated to sessions export for thread ${thread}; ${remediation}`,
  );
}

function itemClaims(path: string, input: Buffer, current: boolean, context: PlanContext): Claim[] {
  const { repo, prefixes, matches } = context;
  const receipt = lstatSync(path + receiptSuffix, { throwIfNoEntry: false });
  const { table, bad, rows: read } = readTable(path, input);
  if (table === undefined) {
    if (receipt !== undefined || current) throw new Error("missing Items table");
    return [];
  }
  if (receipt !== undefined && !receipt.isFile()) throw new Error("unreadable plan receipts");
  const allReceipts = readReceipts(path);
  const receiptEntries: [string, Record<string, unknown>][] = [];
  for (const key of allReceipts.keys()) {
    const row = allReceipts.get(key);
    if (row !== undefined && row.retired === undefined) receiptEntries.push([key, row]);
  }
  const receipts = receiptEntries.map(([, row]) => row);
  const failures = bad.map(({ line, message }) => ({
    line,
    message: `${message}; action: fix line ${line} of ${path}`,
  }));
  for (const [key, record] of receiptEntries) {
    const item = record.item;
    if (text(item) && table.rows.has(item)) continue;
    try {
      checkOrphanReceipt(path, key, record, context);
    } catch (error) {
      failures.push({ line: 1, message: reason(error) });
    }
  }
  const fields = table.columns.map(({ key, name }) => key ?? name.toLowerCase());
  const items: ItemRow[] = read ?? [];
  if (read === undefined)
    for (const id of table.rows.keys()) items.push({ id, cells: table.rows.get(id) ?? [] });
  const claims = items.flatMap(({ id, cells, line }) => {
    const lineOf = () => line ?? itemLine(table, id);
    const field = (key: string) => decode(cells[fields.indexOf(key)] ?? "");
    try {
      if (!text(field("state"))) throw new Error("missing item state");
      const kind = stateKind(field("state"), prefixes);
      if (kind === "done") return [];
      const [, forge, project, number] = pullUrl.exec(field("prIssue")) ?? [];
      const head_sha = field("head sha");
      const pr =
        forge !== undefined && text(head_sha) ? { forge, repo, id: number, head_sha } : undefined;
      if (pr !== undefined && !matches(`${pr.forge}/${project ?? ""}`))
        throw new Error("ambiguous plan PR");
      const anchors = receipts.filter((row) => row.item === id);
      const row: Row = {};
      for (const key of ["path", "admin_dir", "branch"])
        if (text(field(key))) row[key] = field(key);
      const rows = located([...anchors, { ...row, pr }]);
      const running = anchors.length > 0 || !idle.has(kind ?? "");
      if (rows.length === 0 && running) {
        const threads = field("threads").split(",");
        for (const { thread } of anchors) if (text(thread)) threads.push(thread);
        const at = `${path}:${lineOf()}`;
        unlocated({ at, path, id }, threads, context);
      }
      return activeClaims(rows, id, repo);
    } catch (error) {
      const message = reason(error);
      const action = message.includes("action:") ? "" : `; action: fix item ${id} in ${path}`;
      failures.push({ line: lineOf(), message: `${message}${action}` });
      return [];
    }
  });
  if (failures.length > 0) {
    failures.sort((a, b) => a.line - b.line);
    const found = failures.map(({ line, message }) => `${path}:${line}: ${message}`);
    throw new Error(found.join(nextFailure));
  }
  return claims;
}
export function planClaims(
  file: string,
  repo: string,
  config: AssetsLoad,
  host: PlanHost,
): Claim[] {
  const prefixes = planPrefixes(config);
  if (!config.ok) throw new Error("unreadable assets");
  const matches = repoMatcher(repo, repoAliases(config.assets));
  const dir = join(dirname(file), "plans");
  const names = new Set(readdirSync(dir).sort());
  const failures: string[] = [];
  for (const name of names)
    if (name.endsWith(receiptSuffix) && !names.has(name.slice(0, -receiptSuffix.length)))
      failures.push(`${join(dir, name)}:1: orphan plan receipt`);
  const claims = [...names]
    .filter((name) => name.endsWith(".md"))
    .flatMap((name) => {
      const path = join(dir, name);
      try {
        return planFile(path, { ...host, repo, prefixes, matches });
      } catch (error) {
        const message = reason(error);
        failures.push(message.startsWith(`${path}:`) ? message : `${path}:1: ${message}`);
        return [];
      }
    });
  if (failures.length > 0) throw new Error(failures.join(nextFailure));
  return claims;
}
