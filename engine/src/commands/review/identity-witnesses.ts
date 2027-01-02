import { pythonRegex } from "../../parity/regex.ts";
import { isDict, type PyObject } from "../landing/forge/py-json.ts";

const routePattern = "pull-requests|pulls?|merge_requests|issues";
const tailPattern = `/(${routePattern})/(?:[./]+)?([^/?#]+)`;
const flatPattern = `(?=-(${routePattern})-)`;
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
const string = (value: unknown) => (typeof value === "string" ? value : "");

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

type DecodedRef = readonly [string, string, string];

/** Match Python `change.target(namespace)` for readers that pass `row.get("repo")`. */
export function readerTarget(
  reqDec: DecodedRef | undefined,
  rowRepo: string | undefined,
  reader: string,
): DecodedRef | undefined {
  if (
    reqDec === undefined ||
    (reqDec[0] !== "local" && reqDec[0] !== "claim") ||
    (reader !== "author" && reader !== "checkout" && reader !== "binding")
  )
    return reqDec;
  const ns = rowRepo ?? "";
  return reqDec[1] === ns ? reqDec : [reqDec[0], ns, reqDec[2]];
}
