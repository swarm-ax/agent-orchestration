import { lstatSync, readdirSync } from "node:fs";
import { join } from "node:path";

import { pythonRegex } from "../../parity/regex.ts";
import { decode, parseTable } from "../../plan-catalog/boundary.ts";
import { readReceipts } from "../../plan-catalog/receipts.ts";
import { defaultStatePrefixes, stateKind } from "../../plan-catalog/states.ts";
import { ledgerLines } from "../ledger/reader.ts";
import { bytes, locators, object, text, type Claim, type Row } from "./ownership-source.ts";

const repoHeader = pythonRegex(
  String.raw`^\s*(?:[-*] )?(?:repo|repository|forge repo):\s*([^\r\n]+)$`,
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
function activeClaims(rows: Row[], id: string, repo: string): Claim[] {
  const located = rows.filter(({ path, admin_dir, branch, pr }) =>
    [path, admin_dir, branch, pr].some((value) => value !== undefined),
  );
  if (located.length === 0) throw new Error("no verified ownership locator");
  return located.flatMap((row) => locators(row, id, "active", repo));
}
function planFile(path: string, repo: string): Claim[] {
  const input = bytes(path);
  const table = parseTable(input);
  const receipt = lstatSync(path + receiptSuffix, { throwIfNoEntry: false });
  if (table === undefined) {
    if (receipt !== undefined || input.includes("## Current state"))
      throw new Error("missing Items table");
    return [];
  }
  const names = [...table.source.slice(0, table.start).matchAll(repoHeader)];
  if (names.length > 1) throw new Error("ambiguous plan repository");
  const named = names[0]?.[1]?.trim().replaceAll(pythonRegex(String.raw`^\x60|\x60$`, "g"), "");
  if (named?.includes("/") === true && !named.startsWith("/") && !belongs(named, repo)) return [];
  if (receipt !== undefined && !receipt.isFile()) throw new Error("unreadable plan receipts");
  const receipts = [...readReceipts(path).values()].filter((row) => row.retired === undefined);
  for (const { item } of receipts)
    if (!text(item) || !table.rows.has(item)) throw new Error("receipt without a plan item");
  const fields = table.columns.map(({ key, name }) => key ?? name.toLowerCase());
  return [...table.rows].flatMap(([id, cells]) => {
    const field = (key: string) => decode(cells[fields.indexOf(key)] ?? "");
    if (!text(field("state"))) throw new Error("missing item state");
    if (stateKind(field("state"), defaultStatePrefixes) === "done") return [];
    const [, forge, project, number] = pullUrl.exec(field("prIssue")) ?? [];
    const head_sha = field("head sha");
    const pr =
      forge !== undefined && text(head_sha) ? { forge, repo, id: number, head_sha } : undefined;
    if (pr !== undefined && !belongs(`${pr.forge}/${project ?? ""}`, repo))
      throw new Error("ambiguous plan PR");
    const anchors = receipts.filter((row) => row.item === id);
    const row: Row = {};
    for (const key of ["path", "admin_dir", "branch"]) if (text(field(key))) row[key] = field(key);
    return activeClaims([...anchors, { ...row, pr }], id, repo);
  });
}
export function planClaims(home: string, repo: string): Claim[] {
  const dir = join(home, "plans");
  const names = new Set(readdirSync(dir).sort());
  for (const name of names)
    if (name.endsWith(receiptSuffix) && !names.has(name.slice(0, -receiptSuffix.length)))
      throw new Error("orphan plan receipt");
  return [...names]
    .filter((name) => name.endsWith(".md"))
    .flatMap((name) => planFile(join(dir, name), repo));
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
export function ledgerClaims(home: string, repo: string): Claim[] {
  const file = join(home, "ledger.jsonl");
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
    if (!belongs(named, repo)) continue;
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
