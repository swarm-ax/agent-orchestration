import { pythonRegex } from "../../parity/regex.ts";
import { cleanRef } from "../../projection/clean-ref.ts";
import { isDict, type PyObject } from "../landing/forge/py-json.ts";
import { isMap, truthy, type Row } from "./projection.ts";
import { isAscii } from "./report-text.ts";

const routePattern = "pull-requests|pulls?|merge_requests|issues";
const tailPattern = `/(${routePattern})/(?:[./]+)?([^/?#]+)`;
const tail = pythonRegex(tailPattern, "i");
const flatPattern = `(?=-(${routePattern})-)`;
const flat = pythonRegex(flatPattern, "i");
const routeEnd = pythonRegex(`/(?:${routePattern})/?$`);
const nav = pythonRegex(
  "^(?:/(?:files|commits|changes|diffs|checks|overview)(?:/[a-fA-F0-9]+)?)?/?\\Z",
);
const flatNav = pythonRegex(
  "^([0-9]+)-(?:files|commits(?:-[a-fA-F0-9]+)?|changes|diffs|checks|overview)\\Z",
);
const tokenPattern = pythonRegex("^[A-Za-z0-9][A-Za-z0-9_.:-]*\\Z");
const digits = pythonRegex("^[0-9]+\\Z");
const printablePattern = pythonRegex("^[ -~]*\\Z");
const allTails = pythonRegex(tailPattern, "gi");
const allFlats = pythonRegex(flatPattern, "gi");
const shortPattern = pythonRegex("^(pr[-_ #]+)?([0-9]+)\\Z", "i");
const delimiter = pythonRegex("[?#]");
const printable = (text: string) => printablePattern.test(text);
const safe = (text: string) => printable(text) && text.trim() !== "";
const string = (value: unknown) => (typeof value === "string" ? value : "");

export function supportsWitnesses(row: Row, raw?: string): boolean {
  const data = isMap(row.ref_identity) ? row.ref_identity : {};
  return [raw, row.ref, data.local_id, data.claim, data.item_id].every((value) =>
    isAscii(string(value)),
  );
}

export function witnessToken(text: string): string | null {
  if (!tokenPattern.test(text)) return null;
  return digits.test(text) ? text.replace(pythonRegex("^0+"), "") || "0" : text;
}

function routed(raw: string, path: string, routes: RegExpExecArray[], last: RegExpExecArray) {
  const prefix = path.slice(0, last.index).replace(pythonRegex("/-\\Z"), "");
  const repo = prefix.slice(prefix.indexOf("://") + 3);
  const valid =
    routes.length === 1 &&
    pythonRegex("^https?://").test(path) &&
    prefix.includes("://") &&
    repo.split("/").every((segment) => segment !== "" && segment !== "." && segment !== "..") &&
    nav.test(path.slice(last.index + last[0].length)) &&
    last[0].split("/").length === 3 &&
    printable(raw) &&
    !path.includes("@");
  return {
    shape: valid ? "web" : "candidate",
    route: string(last[1]).toLowerCase(),
    parts: routes.map((m) => string(m[2])),
  };
}

function pathLeaf(raw: string): string {
  let end = raw.length;
  while (end > 0 && (raw[end - 1] === "/" || raw[end - 1] === "\\")) end--;
  let start = end;
  while (start > 0 && raw[start - 1] !== "/" && raw[start - 1] !== "\\") start--;
  return raw.slice(start, end);
}

type Spelling = { shape: string; route: string | null; parts: string[] };
export function classifySpelling(raw: string): Spelling {
  const marker = raw.indexOf("#");
  const path = string(raw.split(delimiter, 1)[0]);
  const routes = [...path.matchAll(allTails)];
  const last = routes.at(-1);
  if (last) return routed(raw, path, routes, last);
  if (marker >= 0) {
    const suffix = string(raw.slice(marker + 1).split("?", 1)[0]);
    return {
      shape: pythonRegex("://|@").test(path) ? "transport" : "hash",
      route: null,
      parts: [suffix.replace(pythonRegex("^[./]+"), "")],
    };
  }
  const short = shortPattern.exec(raw);
  if (short)
    return {
      shape: short[1] !== undefined ? "pr" : "short",
      route: null,
      parts: [string(short[2])],
    };
  const match = [...path.matchAll(allFlats)].at(-1);
  if (match?.[1] !== undefined) {
    const part = path.slice(match.index + match[1].length + 2);
    if (witnessToken(part) !== null)
      return {
        shape: "flattened",
        route: match[1].toLowerCase(),
        parts: [flatNav.exec(part)?.[1] ?? part],
      };
  }
  if (pythonRegex("://|[@?]").test(raw) || routeEnd.test(raw))
    return { shape: "candidate", route: null, parts: [] };
  const local = pythonRegex("^(?:[/~\\\\]|\\.\\.?/|[A-Za-z]:[/\\\\])").test(raw)
    ? pathLeaf(raw)
    : raw;
  return { shape: "local", route: null, parts: [local] };
}

type Keys = { items: Set<string>; spellings: Set<string>; prefixes: Set<string> };

function addSpellings(keys: Keys, text: string, { shape, parts }: Spelling, cut: boolean) {
  if (cut) {
    if (safe(text) && !pythonRegex("[@?/]").test(text)) keys.prefixes.add(text);
    return;
  }
  let value: string;
  if (shape === "local") value = string(parts[0]);
  else if (shape === "web") value = string(text.split(delimiter, 1)[0]);
  else if (
    ["short", "pr", "hash", "flattened"].includes(shape) &&
    !pythonRegex("^(?:[/~.]|[A-Za-z]:[/\\\\])").test(text)
  )
    value = text;
  else return;
  if (!safe(value) || value === "item" || pythonRegex("[@?]").test(value)) return;
  keys.spellings.add(value);
  const projection = cleanRef(value);
  if (projection?.length === 64) keys.prefixes.add(projection);
  else if (projection !== null && projection !== "item") keys.spellings.add(projection);
}

export function discoverRowKeys(row: Row, raw?: string): Keys {
  const keys: Keys = { items: new Set(), spellings: new Set(), prefixes: new Set() };
  const data = isMap(row.ref_identity) ? row.ref_identity : {};
  const label = raw ?? string(row.ref);
  function witness(value: string | null) {
    if (value !== null && value !== "item" && safe(value)) keys.items.add(value);
  }
  function observe(text: string, legacy = false) {
    const spelling = classifySpelling(text);
    const cut = legacy && text.length === 64;
    addSpellings(keys, text, spelling, cut);
    if (cut) return;
    for (const part of spelling.parts) {
      if (spelling.shape === "local") {
        if (!legacy || !truthy(data.local_id)) witness(witnessToken(part) ?? part);
      } else witness(witnessToken(part.replaceAll(pythonRegex("%3([0-9])", "g"), "$1")));
    }
  }
  observe(label, raw === undefined);
  const claim = string(data.claim);
  if (claim.includes("#") || tail.test(claim) || flat.test(claim)) observe(claim);
  const local = string(data.local_id);
  if (local) observe(local);
  witness(witnessToken(string(data.item_id)));
  return keys;
}

// Scope cleans the whole spelling, without cleanRef's filesystem basename step.
function scopeCleanSpelling(value: string): string {
  const key = value.trim().replaceAll(pythonRegex("[^A-Za-z0-9._#:-]+", "g"), "-");
  let start = 0;
  let end = key.length;
  while (start < end && key[start] === "-") start++;
  while (end > start && key[end - 1] === "-") end--;
  return key.slice(start, Math.min(end, start + 64)) || "item";
}

function prefixMatch(a: Keys, b: Keys) {
  for (const prefix of a.prefixes)
    for (const spelling of b.spellings)
      if (spelling.startsWith(prefix) || scopeCleanSpelling(spelling).startsWith(prefix))
        return true;
  return false;
}

export function sharesDirectWitness(
  req: Keys,
  cand: Keys,
  event: unknown,
  ref: unknown,
  raw: string,
): boolean {
  return (
    !req.items.isDisjointFrom(cand.items) ||
    !req.spellings.isDisjointFrom(cand.spellings) ||
    !req.prefixes.isDisjointFrom(cand.prefixes) ||
    prefixMatch(req, cand) ||
    prefixMatch(cand, req) ||
    (safe(raw) &&
      ((event === "escalate" && ref === raw) ||
        (raw.includes("://") &&
          (raw.includes("?") || raw.includes("#")) &&
          ref === scopeCleanSpelling(raw))))
  );
}

// PR-N is a local label with an unverified external claim, unlike a bare number.
export const localPr = pythonRegex(String.raw`^pr-[1-9][0-9]{0,31}\Z`, "i");

export function ownLabel(row: PyObject, raw: string, numbered: boolean): boolean {
  const id = row.get("ref_identity");
  return (
    isDict(id) &&
    id.get("version") === 1 &&
    id.get("kind") === "local" &&
    id.get("local_id") === raw &&
    (numbered ? id.size === 5 && id.get("external") === "unverified" : id.size === 4)
  );
}

type Shadow = { prior: boolean; rounds: number; advisory: boolean; decision: boolean };
type NumberedHistory = {
  visit: (row: PyObject, repo: string | null) => void;
  snapshot: () => Shadow;
};

// A repeated claim suppresses the advisory only. New rows still need ref_shadow.
export function numberedHistory(ref: string): NumberedHistory {
  const numbered = localPr.test(ref);
  let prior = false;
  let rounds = 0;
  let advisory = false;
  let decision = false;
  function visit(row: PyObject, repo: string | null) {
    if (!numbered) return;
    prior = true;
    if (row.get("event") === "review-cap") decision = true;
    if (row.get("event") !== "review-round") return;
    rounds++;
    const id = row.get("ref_identity");
    if (!isDict(id) || id.get("namespace") !== repo) advisory = true;
  }
  return { visit, snapshot: (): Shadow => ({ prior, rounds, advisory, decision }) };
}

export function sameShadow(a: Shadow, b: Shadow): boolean {
  return (
    a.prior === b.prior &&
    a.rounds === b.rounds &&
    a.advisory === b.advisory &&
    a.decision === b.decision
  );
}
