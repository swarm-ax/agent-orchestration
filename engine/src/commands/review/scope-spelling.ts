// How Python spells a stored or typed label: `spelling()` of orch_gate_identity_sources.py and
// `_matches_shorthand_spellings` of orch_gate_identity_kind.py, as far as `scope --ref` asks.
import { pythonRegex } from "../../parity/regex.ts";
import { cleanRef } from "../../projection/clean-ref.ts";

const ROUTES = ["pull-requests", "pull", "pulls", "merge_requests", "issues"];
/** `_FLAT`: the last route of a URL cleaned into a label, in any case, then its number. */
const FLAT = pythonRegex(
  String.raw`^.*-(pull-requests|pulls?|merge_requests|issues)-([0-9]+)(-.*)?\Z`,
  "i",
);
/** `_FLAT_NAV`: the page after that number, in lower case; only `commits` takes a hash. */
const FLAT_NAV = pythonRegex(
  String.raw`^(?:-(?:files|commits(?:-[a-fA-F0-9]+)?|changes|diffs|checks|overview))?\Z`,
);
const FLAT_TAIL = pythonRegex(
  String.raw`^.*-(?:pull-requests|pulls?|merge_requests|issues)-(.*)\Z`,
  "i",
);
const WEB = pythonRegex(String.raw`^https?://`, "i");
/** A route word between the separators of a URL or of its cleaned label. */
const SEGMENT = pythonRegex(
  String.raw`[-/](?:pull-requests|pulls?|merge_requests|issues)[-/]`,
  "i",
);
const ITEM_URL = pythonRegex(
  String.raw`^https?://[^?#]+/(pull-requests|pulls?|merge_requests|issues)/([0-9]+)(/[^?#]*)?\Z`,
  "i",
);
/** The pages of an item URL, in lower case, that `_NAV` and `_FLAT_NAV` both read. */
const PAGE = pythonRegex(
  String.raw`^(?:/(?:files|commits(?:/[a-fA-F0-9]+)?|changes|diffs|checks|overview))?/?\Z`,
);
const PATH_LIKE = pythonRegex(String.raw`^(?:/|\./|\.\./|~|\\|[A-Za-z]:[/\\])`);

/** The route and number of a flattened label; a label cut at 64 characters states neither. */
export function flatUrl(label: string): { route: string; item: string } | undefined {
  if (label.length === 64 || label.includes("#")) return undefined;
  const match = FLAT.exec(label);
  if (match === null || !FLAT_NAV.test(match[3] ?? "")) return undefined;
  return { route: match[1] ?? "", item: match[2] ?? "" };
}

/**
 * The route and number a label states as a URL, whole or flattened. `odd` when Python may read it
 * otherwise than a plain item URL: cut at 64 characters, another spelling of the scheme or page, a
 * query or fragment, or no number.
 */
export function labelRoute(label: string): { route: string; item: string } | "odd" | undefined {
  const web = WEB.test(label);
  if (!web && !SEGMENT.test(label)) return undefined;
  if (label.length === 64) return "odd";
  if (!web) return flatUrl(label) ?? "odd";
  const match = label.startsWith("http") ? ITEM_URL.exec(label) : null;
  if (match === null || !PAGE.test(match[3] ?? "")) return "odd";
  return { route: match[1] ?? "", item: match[2] ?? "" };
}

const unprefixed = (value: string): string => {
  let first = 0;
  while (value[first] === "." || value[first] === "/") first += 1;
  return value.slice(first);
};

const beforeQuery = (value: string): string => value.split("?")[0] ?? "";

/** The parts Python reads an item from: after a route, a `#`, a flattened route, or the whole. */
export function spelledItems(value: string): string[] {
  const at = value.indexOf("#");
  const path = beforeQuery(at < 0 ? value : value.slice(0, at));
  const segments = path.split("/");
  const tails = segments.flatMap((segment, index) => {
    if (index === 0 || !ROUTES.includes(segment.toLowerCase())) return [];
    const next = segments.slice(index + 1).find((one) => unprefixed(one) !== "");
    return next === undefined ? [] : [unprefixed(next)];
  });
  if (tails.length > 0) return tails;
  if (at >= 0) return [unprefixed(beforeQuery(value.slice(at + 1)))];
  const flat = FLAT_TAIL.exec(path)?.[1];
  if (flat !== undefined) return [flat, flatUrl(path)?.item ?? flat];
  if (!PATH_LIKE.test(value)) return [path];
  return [
    value
      .split("\\")
      .join("/")
      .split("/")
      .findLast((part) => part !== "") ?? "",
  ];
}

/** `_normalize_spelling_host`: what precedes the first slash, in lower case. */
function foldHost(spelling: string): string {
  const slash = spelling.indexOf("/");
  return slash < 0 ? spelling : spelling.slice(0, slash).toLowerCase() + spelling.slice(slash);
}

/** A label and, under 64 characters, what the ledger cleans it to, hosts folded. */
function spellingsOf(label: string): string[] {
  const cleaned = cleanRef(label) ?? "";
  const kept = cleaned !== "" && cleaned.length < 64 ? [cleaned] : [];
  return [label, ...kept].map((one) => foldHost(one));
}

/**
 * The stored label and the input both spell the proved repository, with its lower-case host and
 * its path in the proof's case. Each is read by its own length, and the input names a whole form.
 */
export function spells(stored: string, raw: string, repo: string, item: string): boolean {
  // A stored label of 64 characters is a cut one, which spells nothing.
  if (stored.length === 64) return false;
  const path = repo.slice(repo.indexOf("/") + 1);
  const forms = [repo, `${repo}.git`, path].map((one) => `${one}#${item}`);
  const exact = new Set(forms.map((form) => foldHost(form)));
  const accepted = new Set(forms.flatMap((form) => spellingsOf(form)));
  const read = spellingsOf(raw);
  return (
    read.some((one) => exact.has(one)) &&
    [...spellingsOf(stored), ...read].every((one) => accepted.has(one))
  );
}
