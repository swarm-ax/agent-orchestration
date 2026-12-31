import { isIPv6 } from "node:net";

import { printable, pyPlanPrintable, pyPrintable } from "../../host/text.ts";
import { pythonRegex } from "../../parity/regex.ts";
import {
  forgeRefNumber,
  itemPauseReasons,
  labels,
  pauseRepoOf,
  pauseView,
  refKey,
} from "../../plan-catalog/pauses.ts";
import { trimNoBom } from "../../plan-catalog/queries.ts";
import { hold, refsState } from "../../supervision/plan-fields.ts";
import { deferNow } from "../selection/types.ts";
import type { Plan, Row, Use } from "./board-plans.ts";

const ITEM_ID = pythonRegex(String.raw`^[A-Za-z0-9][A-Za-z0-9._-]*\Z`);
const MARKER = "<!-- orch:paused ";
const PLAN_LAYOUT = pythonRegex(String.raw`[\t\r\n]`, "g");
const REPO_PADDING = pythonRegex(
  String.raw`^( *(?:[-*] +)?(?:repo|forge repo|repository): +[a-z0-9][a-z0-9-]*/[a-z0-9_.-]+)[  ]+(?=\r?$)`,
  "gim",
);
const SPACES = pythonRegex(String.raw`\s+\Z`, "u");
const REF_PARTS = pythonRegex(String.raw`[,\s]+`, "u");
const AUTHORITY = pythonRegex(String.raw`^[a-z][a-z0-9+.-]*://([^/?#]*)`, "i");
const URL_DELIMITERS = pythonRegex(String.raw`[/?#@:]`);
const BRACKETS = pythonRegex(String.raw`[\[\]]`);
const IP_LITERAL = pythonRegex(String.raw`^\[([^\[\]]+)\](?::[^\[\]]*)?\Z`);
const IP_FUTURE = pythonRegex(String.raw`^v[0-9a-fA-F]+\..+\Z`);

type PauseView = ReturnType<typeof pauseView>;

export function boardPauseView(
  text: string,
  use: Use,
  locale: Readonly<Record<string, string | undefined>>,
): PauseView {
  if (use === "backlog") {
    // Repo fields are stripped before either reader interprets the name.
    const checked = text.replace(REPO_PADDING, "$1");
    if (!pyPlanPrintable(checked.replace(PLAN_LAYOUT, ""))) deferNow("plan text needs Python");
    printable(text, locale);
  }
  let view: PauseView;
  try {
    view = pauseView(text);
  } catch {
    return deferNow("pause state needs Python");
  }
  // A JSON escape can introduce a character absent from the literal plan text.
  const keyPrintable = use === "backlog" ? pyPlanPrintable : pyPrintable;
  if (view.keys.some((key) => !keyPrintable(key))) deferNow("plan text needs Python");
  if (use === "backlog") for (const key of view.keys) printable(key, locale);
  return view;
}

/** Credential stripping assumes an authority Python's urlsplit accepts. */
function checkAuthority(raw: string): void {
  const authority = AUTHORITY.exec(trimNoBom(raw).replace(PLAN_LAYOUT, ""))?.[1];
  if (authority === undefined) return;
  const normalized = authority.replaceAll("@", "").replaceAll(":", "").normalize("NFKC");
  if (URL_DELIMITERS.test(normalized)) deferNow("plan pause URL needs Python");
  if (!BRACKETS.test(authority)) return;
  const start = authority.lastIndexOf("@") + 1;
  const literal = IP_LITERAL.exec(authority.slice(start))?.[1];
  if (
    authority.indexOf("[") !== start ||
    literal === undefined ||
    (!isIPv6(literal) && !IP_FUTURE.test(literal))
  )
    deferNow("plan pause URL needs Python");
}

type Ref = { key: string; rank: number };
type Pauses = { item: string | undefined; ref: Ref | undefined };

function firstRef(left: Ref | undefined, right: Ref | undefined): Ref | undefined {
  return left === undefined || (right !== undefined && right.rank < left.rank) ? right : left;
}

/** A row can match a literal label or a bare query for a qualified label. */
function addRow(
  byLabel: Map<string, Pauses>,
  row: Row,
  repo: string | undefined,
  keys: ReadonlySet<string>,
  refs: ReadonlyMap<string, Ref>,
): void {
  const own = labels(row.id, row.ref, repo);
  const queries = new Set<string>();
  let ref: Ref | undefined;
  for (const label of own) {
    ref = firstRef(ref, refs.get(label));
    queries.add(label);
    const bare = forgeRefNumber(label);
    if (bare !== undefined) queries.add(bare);
  }
  const itemKey = "item " + row.id;
  const item = keys.has(itemKey) ? itemKey : undefined;
  for (const query of queries) {
    if (query === "") continue;
    const previous = byLabel.get(query);
    byLabel.set(query, { item: previous?.item ?? item, ref: firstRef(previous?.ref, ref) });
  }
}

/** Item records follow row order, ref records follow marker order. */
function itemHolds(
  rows: readonly Row[],
  repo: string | undefined,
  keys: ReadonlySet<string>,
  refs: ReadonlyMap<string, Ref>,
  bareRefs: ReadonlyMap<string, Ref>,
): Map<string, string> {
  const byLabel = new Map<string, Pauses>();
  for (const row of rows) addRow(byLabel, row, repo, keys, refs);
  const byId = new Map<string, string>();
  for (const id of new Set(rows.map((row) => row.id))) {
    const query = refKey(id, repo);
    const match = byLabel.get(query);
    const direct = firstRef(refs.get(query), bareRefs.get(query));
    const key = match?.item ?? firstRef(match?.ref, direct)?.key;
    if (key !== undefined) byId.set(id, key);
  }
  return byId;
}

function matchingHolds(
  rows: readonly Row[],
  repo: string | undefined,
  keys: ReadonlySet<string>,
): Map<string, string> {
  const refs = new Map<string, Ref>();
  const bareRefs = new Map<string, Ref>();
  let rank = 0;
  for (const key of keys) {
    if (!key.startsWith("ref ")) continue;
    const raw = key.slice(4);
    const query = refKey(raw, repo);
    const entry = { key, rank: rank++ };
    if (!refs.has(query)) refs.set(query, entry);
    const bare = forgeRefNumber(query);
    if (bare !== undefined && !bareRefs.has(bare)) bareRefs.set(bare, entry);
  }
  return itemHolds(rows, repo, keys, refs, bareRefs);
}

function readReasons(view: PauseView): Record<string, string> {
  const [start, end] = view.span ?? [0, 0];
  const marker = view.plain.slice(start + 1, end).find((line) => line.startsWith(MARKER)) ?? "";
  // pauseView already validated that this marker holds a JSON object of strings.
  return JSON.parse(marker.replace(SPACES, "").slice(MARKER.length, -" -->".length)) as Record<
    string,
    string
  >;
}

function checkPauseUrls(rows: readonly Row[], keys: readonly string[]): void {
  for (const key of keys) if (key.startsWith("ref ")) checkAuthority(key.slice(4));
  for (const row of rows) {
    checkAuthority(row.id);
    checkAuthority(row.ref);
    for (const part of row.ref.split(REF_PARTS)) checkAuthority(part);
  }
}

function pauseReasons(
  plan: Plan,
  view: PauseView,
  text: string,
  whole: boolean,
): Map<string, string> {
  const rows = plan.rows ?? [];
  const ids = rows.map(({ id }) => id);
  if (!whole) checkPauseUrls(rows, view.keys);
  if (whole || (new Set(ids).size === ids.length && ids.every((id) => ITEM_ID.test(id)))) {
    const state = refsState(rows.map(({ id, ref }): [string, string | undefined] => [id, ref]));
    return itemPauseReasons(text, state, ids, plan.repo);
  }
  const repo = plan.repo ?? pauseRepoOf(view.plain, undefined);
  const byId = matchingHolds(rows, repo, new Set(view.keys));
  const reasons = readReasons(view);
  return new Map([...byId].map(([id, key]) => [id, reasons[key] ?? ""]));
}

export function holdsOf(plan: Plan, text: string, view: PauseView, use: Use): void {
  if (view.keys.length === 0) return;
  const whole = view.keys.includes("plan");
  const blank = view.keys.some((key) => key.startsWith("ref ") && trimNoBom(key.slice(4)) === "");
  plan.paused = whole || (use !== "tick" && blank);
  plan.holds = (whole ? ["plan"] : view.keys).map((key) => hold(plan.slug, key));
  if (use === "board-json") {
    if (!whole) checkPauseUrls(plan.rows ?? [], view.keys);
    const scoped = whole
      ? new Map((plan.rows ?? []).map(({ id }) => [id, "plan"]))
      : matchingHolds(
          plan.rows ?? [],
          plan.repo ?? pauseRepoOf(view.plain, undefined),
          new Set(view.keys),
        );
    const holds = new Map<string, string>();
    scoped.forEach((key, id) => holds.set(id, hold(plan.slug, key)));
    plan.itemHolds = holds;
    plan.held = new Set(holds.keys());
    return;
  }
  const reasons = pauseReasons(plan, view, text, whole);
  if (use === "backlog") plan.pauseReasons = reasons;
  else plan.held = new Set(reasons.keys());
}
