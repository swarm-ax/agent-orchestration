import { lstatSync, readdirSync, realpathSync, statSync } from "node:fs";
import { dirname, join } from "node:path";

import { loadAssets, type AssetsLoad } from "../../core/assets.ts";
import { pythonRegex } from "../../parity/regex.ts";
import {
  cells as tableCells,
  currentHeading,
  decode,
  endMarker,
  parseTable,
  startMarker,
  visiblePlanLines,
  type Table,
} from "../../plan-catalog/boundary.ts";
import { readReceipts } from "../../plan-catalog/receipts.ts";
import { stateKind, type StatePrefixes } from "../../plan-catalog/states.ts";
import { aliasRepo, repoAliases, type Aliases } from "../landing/identity.ts";
import { ledgerLines } from "../ledger/reader.ts";
import {
  bytes,
  locators,
  object,
  planPrefixes,
  text,
  type Claim,
  type Row,
} from "./ownership-source.ts";

const repoHeader = pythonRegex(
  String.raw`^[ \t]*(?:[-*] )?(?:repo|repository|forge repo):[ \t]*(.*)$`,
  "gimu",
);
const pullUrl = pythonRegex(
  String.raw`https?://([^/]+)/(.+?)/(?:pull|-/merge_requests)/([1-9]\d*)\b`,
);
const receiptSuffix = ".dispatch.json";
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
function repoMatcher(repository: string, aliases: Aliases): (value: unknown) => boolean {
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
const located = (rows: Row[]): Row[] =>
  rows.filter(({ path, admin_dir, branch, pr }) =>
    [path, admin_dir, branch, pr].some((value) => value !== undefined),
  );
const activeClaims = (rows: Row[], id: string, repo: string): Claim[] =>
  rows.flatMap((row) => locators(row, id, "active", repo));
const reason = (error: unknown): string => (error instanceof Error ? error.message : String(error));
const note = (message: string) => process.stderr.write(`ownership: ${message}\n`);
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
  return names.some((name) => !name.includes("/") || matches(name));
}
export function ownershipAssets(file: string): AssetsLoad {
  return loadAssets(file, (path) =>
    lstatSync(path, { throwIfNoEntry: false }) === undefined ? undefined : bytes(path),
  );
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
function readTable(path: string, input: Buffer): Table | undefined {
  try {
    return parseTable(input);
  } catch (error) {
    const line = tableLine(input.toString("utf8"), reason(error));
    throw new Error(`${path}:${line}: ${reason(error)}`);
  }
}
/** The 1-based line of an item's row, searched from the Items table itself. */
function itemLine({ source, start, columns }: Table, id: string): number {
  const at = columns.findIndex(({ key }) => key === "id");
  const first = source.slice(0, start).split("\n").length - 1;
  const found = source
    .split("\n")
    .findIndex((row, i) => i >= first && decode(tableCells(row)[at] ?? "") === id);
  return found + 1 || 1;
}
type PlanContext = {
  repo: string;
  prefixes: StatePrefixes;
  matches: (named: string) => boolean;
};
// Open work that nobody is running yet: it has no checkout to protect.
const idle = new Set(["pending", "blocked", "needs-owner"]);
function planFile(path: string, context: PlanContext): Claim[] {
  const { repo, prefixes, matches } = context;
  const input = planBytes(path);
  const receipt = lstatSync(path + receiptSuffix, { throwIfNoEntry: false });
  const plan = new TextDecoder("utf-8", { fatal: true }).decode(input);
  const visible = visiblePlanLines(plan);
  const current = visible.some((line) => currentHeading.test(line));
  if (current || receipt !== undefined) {
    const items = visible.findIndex((line) => line.trimStart().startsWith("|"));
    const header = (items < 0 ? visible : visible.slice(0, items)).join("\n");
    const names = [...header.matchAll(repoHeader)];
    if (names.length > 1) throw new Error("ambiguous plan repository");
    if (names[0] !== undefined && !planRepoMatches(names[0][1] ?? "", matches)) return [];
  } else if (
    !visible.some(
      (line) => standaloneMarker.test(line) || [startMarker, endMarker].includes(line.trim()),
    )
  ) {
    // A note or report: without the section or a marker line it cannot hold an Items table.
    return [];
  }
  const table = readTable(path, input);
  if (table === undefined) {
    if (receipt !== undefined || current) throw new Error("missing Items table");
    return [];
  }
  if (receipt !== undefined && !receipt.isFile()) throw new Error("unreadable plan receipts");
  const receipts = [...readReceipts(path).values()].filter((row) => row.retired === undefined);
  for (const { item } of receipts)
    if (!text(item) || !table.rows.has(item)) throw new Error("receipt without a plan item");
  const fields = table.columns.map(({ key, name }) => key ?? name.toLowerCase());
  return [...table.rows].flatMap(([id, cells]) => {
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
      // Nothing ties a sessions export to an item, so only its own locator covers it.
      if (rows.length === 0 && running)
        throw new Error(`active item ${id} has no ownership locator; add its Branch or path`);
      return activeClaims(rows, id, repo);
    } catch (error) {
      throw new Error(`${path}:${itemLine(table, id)}: ${reason(error)}`);
    }
  });
}
export function planClaims(file: string, repo: string, config: AssetsLoad): Claim[] {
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
        return planFile(path, { repo, prefixes, matches });
      } catch (error) {
        const message = reason(error);
        failures.push(message.startsWith(`${path}:`) ? message : `${path}:1: ${message}`);
        return [];
      }
    });
  if (failures.length > 0) throw new Error(failures.join("\nownership: plans: "));
  return claims;
}

function ledgerLocator(row: Row, ref: Row, repo: string): Row {
  const head_sha = row.head_sha ?? row.head;
  const pr =
    ref.kind === "pr" && text(head_sha)
      ? { forge: ref.authority, repo, id: ref.item_id, head_sha }
      : undefined;
  return {
    path: row.path ?? row.worktree_path ?? row.cwd,
    admin_dir: row.admin_dir,
    branch: row.branch,
    pr: row.pr ?? pr,
  };
}
const events = new Set([
  "select-receipt",
  "select",
  "dispatch-check",
  "review-cap",
  "review-round",
  "complete",
]);
// A reviewer stopped by one of these is paused, not finished: only its verdict closes it.
const paused = new Set<unknown>(["quota", "incomplete"]);
type Located = { at: string; row: Row };
type Attempt = { at: string; reviewer: boolean; rows: Located[] };
type Ledger = {
  attempts: Map<string, Attempt>;
  /** A selection's ID, to the worker's run that `select` bound it to. */
  links: Map<string, string>;
};
type LedgerContext = { repo: string; matches: (named: unknown) => boolean };
/** A verdict or completion ends a run, unless it only paused a reviewer. */
function closeRun(attempts: Map<string, Attempt>, id: string, row: Row): void {
  const attempt = attempts.get(id);
  if (attempt === undefined) return;
  if (row.event === "complete" && paused.has(row.outcome)) {
    attempt.reviewer ||= row.role === "reviewer";
    if (attempt.reviewer) return;
  }
  attempts.delete(id);
}
/** `select` names the worker apart from the selection: one attempt, under the worker's ID. */
function linkWorker({ attempts, links }: Ledger, selection: string, worker: string): void {
  if (selection === worker) return;
  links.set(selection, worker);
  const from = attempts.get(selection);
  if (from === undefined) return;
  attempts.delete(selection);
  const to = attempts.get(worker);
  if (to === undefined) attempts.set(worker, from);
  else {
    to.reviewer ||= from.reviewer;
    to.rows.push(...from.rows);
  }
}
/** The ID of the attempt a row is about, linking the worker a `select` names. */
function attemptId(ledger: Ledger, row: Row): string | undefined {
  // A final review's cap decision names the reviewer's run apart.
  const run = row.event === "review-cap" ? row.worker_run : row.run_id;
  if (row.event === "select" && text(run) && text(row.worker_run)) {
    linkWorker(ledger, run, row.worker_run);
    return row.worker_run;
  }
  return text(run) ? (ledger.links.get(run) ?? run) : undefined;
}
/** Apply one ledger row to the open attempts. */
function applyRow(
  ledger: Ledger,
  row: Row,
  { repo, matches }: LedgerContext,
  { at, pos }: { at: string; pos: number },
): void {
  if (!text(row.event)) throw new Error("bad ledger event");
  if (!events.has(row.event)) return;
  const ref = row.ref_identity === undefined ? {} : object(row.ref_identity);
  const { authority, repo_path } = ref;
  const named = text(authority) && text(repo_path) ? `${authority}/${repo_path}` : row.repo;
  if (!matches(named)) return;
  const id = attemptId(ledger, row);
  // A cap decision without a worker's run opens nothing.
  const cap = row.event === "review-cap";
  if (cap && id === undefined) return;
  if (row.event === "review-round" || row.event === "complete") {
    if (id !== undefined && text(named)) closeRun(ledger.attempts, id, row);
    return;
  }
  const key = id ?? `ledger:${pos}`;
  const attempt = ledger.attempts.get(key) ?? { at, reviewer: false, rows: [] };
  attempt.reviewer ||= cap || row.role === "reviewer";
  attempt.rows.push({ at, row: ledgerLocator(row, ref, repo) });
  ledger.attempts.set(key, attempt);
}
/** Run `read`, naming the ledger line it failed on. */
function atLine<T>(at: string, read: () => T): T {
  try {
    return read();
  } catch (error) {
    throw new Error(`${at}: ${reason(error)}`);
  }
}
/** The export's session IDs: whether each one is still protected by it. */
export type Sessions = ReadonlyMap<string, Claim["state"]>;
/** An unlocated attempt is protected by a live session; a finished one only ends an implementer. */
function covered(id: string, { reviewer }: Attempt, sessions: Sessions): boolean {
  const state = sessions.get(id);
  return state === "active" || (state === "clear" && !reviewer);
}
export function ledgerClaims(
  assets: string,
  repo: string,
  config: AssetsLoad,
  sessions: Sessions = new Map(),
): Claim[] {
  if (!config.ok) throw new Error("unreadable assets");
  const context = { repo, matches: repoMatcher(repo, repoAliases(config.assets)) };
  const file = join(dirname(assets), "ledger.jsonl");
  if (!lstatSync(file).isFile()) throw new Error("unreadable ledger");
  const ledger: Ledger = { attempts: new Map(), links: new Map() };
  for (const { text: line, pos, segment, number } of ledgerLines(file, { stable: true })) {
    if (line.trim() === "") continue;
    const at = `${segment}:${number}`;
    atLine(at, () => applyRow(ledger, object(JSON.parse(line)), context, { at, pos }));
  }
  let omitted = 0;
  const exposed: string[] = [];
  const claims = [...ledger.attempts].flatMap(([id, attempt]) => {
    const usable = attempt.rows.filter(({ row }) => located([row]).length > 0);
    if (usable.length === 0) {
      if (covered(id, attempt, sessions)) omitted += 1;
      else exposed.push(`${attempt.at}: open attempt ${id}`);
    }
    return usable.flatMap(({ at, row }) => atLine(at, () => activeClaims([row], id, repo)));
  });
  const [first] = exposed;
  if (first !== undefined)
    throw new Error(
      `${first} has no ownership locator (${exposed.length} uncovered); ` +
        "pass --sessions-file listing its live session, or record its review-round or complete",
    );
  if (omitted > 0) note(`ledger: unlocated_omitted=${omitted} (covered by the sessions export)`);
  return claims;
}
