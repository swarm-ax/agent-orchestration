import { lstatSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";

import { loadAssets, type AssetsLoad } from "../../core/assets.ts";
import { pythonRegex } from "../../parity/regex.ts";
import {
  currentHeading,
  decode,
  parseTable,
  visiblePlanLines,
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
function activeClaims(rows: Row[], id: string, repo: string): Claim[] {
  const located = rows.filter(({ path, admin_dir, branch, pr }) =>
    [path, admin_dir, branch, pr].some((value) => value !== undefined),
  );
  if (located.length === 0) throw new Error("no verified ownership locator");
  return located.flatMap((row) => locators(row, id, "active", repo));
}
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
function planFile(
  path: string,
  repo: string,
  prefixes: StatePrefixes,
  matches: (named: string) => boolean,
): Claim[] {
  const input = bytes(path);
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
  }
  const table = parseTable(input);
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
    if (!text(field("state"))) throw new Error("missing item state");
    if (stateKind(field("state"), prefixes) === "done") return [];
    const [, forge, project, number] = pullUrl.exec(field("prIssue")) ?? [];
    const head_sha = field("head sha");
    const pr =
      forge !== undefined && text(head_sha) ? { forge, repo, id: number, head_sha } : undefined;
    if (pr !== undefined && !matches(`${pr.forge}/${project ?? ""}`))
      throw new Error("ambiguous plan PR");
    const anchors = receipts.filter((row) => row.item === id);
    const row: Row = {};
    for (const key of ["path", "admin_dir", "branch"]) if (text(field(key))) row[key] = field(key);
    return activeClaims([...anchors, { ...row, pr }], id, repo);
  });
}
export function planClaims(file: string, repo: string, config: AssetsLoad): Claim[] {
  const prefixes = planPrefixes(config);
  if (!config.ok) throw new Error("unreadable assets");
  const matches = repoMatcher(repo, repoAliases(config.assets));
  const dir = join(dirname(file), "plans");
  const names = new Set(readdirSync(dir).sort());
  for (const name of names)
    if (name.endsWith(receiptSuffix) && !names.has(name.slice(0, -receiptSuffix.length)))
      throw new Error("orphan plan receipt");
  return [...names]
    .filter((name) => name.endsWith(".md"))
    .flatMap((name) => planFile(join(dir, name), repo, prefixes, matches));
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
const events = new Set(["select-receipt", "dispatch-check", "review-round", "complete"]);
export function ledgerClaims(assets: string, repo: string, config: AssetsLoad): Claim[] {
  if (!config.ok) throw new Error("unreadable assets");
  const matches = repoMatcher(repo, repoAliases(config.assets));
  const file = join(dirname(assets), "ledger.jsonl");
  if (!lstatSync(file).isFile()) throw new Error("unreadable ledger");
  const attempts = new Map<string, Row[]>();
  for (const { text: line, pos } of ledgerLines(file, { stable: true })) {
    if (line.trim() === "") continue;
    const row = object(JSON.parse(line));
    if (!text(row.event)) throw new Error("bad ledger event");
    if (!events.has(row.event)) continue;
    const ref = row.ref_identity === undefined ? {} : object(row.ref_identity);
    const { authority, repo_path } = ref;
    const named = text(authority) && text(repo_path) ? `${authority}/${repo_path}` : row.repo;
    if (!matches(named)) continue;
    const id = text(row.run_id) ? row.run_id : undefined;
    if (row.event === "complete") {
      if (id !== undefined && text(named) && row.outcome === "ok") attempts.delete(id);
      continue;
    }
    const key = id ?? `ledger:${pos}`;
    const rows = attempts.get(key) ?? [];
    rows.push(ledgerLocator(row, ref, repo));
    attempts.set(key, rows);
  }
  return [...attempts].flatMap(([id, rows]) => activeClaims(rows, id, repo));
}
