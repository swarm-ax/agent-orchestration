// `orch_gate_identity_preflight._check_ref_against_target` without a ledger row, with
// `_parse_web_route_url`: whether `--ref` names the canonical target, as the merged receipt
// reconcile and the receipt-mode range read check it. A `--ref` with non-ASCII text defers:
// Python's Unicode `strip`, `isprintable` and `lower` decide it.
import { strip } from "../../core/yaml.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { Defer, isAscii } from "../review/report-text.ts";
import { normalizeCanonicalTarget, validAuthority, validPath } from "./preflight-args.ts";

// `re.I | re.ASCII`; the input is printable ASCII, so `\s` is a space and `$` is the end.
const WEB_URL = pythonRegex(
  String.raw`^(https?)://([^/?#@\s]+)/(.+?)(?:/-)?/(pull-requests|pulls?|merge_requests|issues)/([1-9][0-9]*)` +
    String.raw`(?:/(?:files|commits(?:/[a-fA-F0-9]+)?|changes|diffs|checks|overview))?/?(?:\?[^#\s]*)?(?:#[^\s]*)?\Z`,
  "i",
);
const PRINTABLE = pythonRegex(String.raw`^[\x20-\x7e]*\Z`);
const ISSUES = "issues";

type Parts = { readonly authority: string; readonly path: string; readonly item: string };

/** `normalize_canonical_target(target)[:3]`, or null. */
function parts(target: unknown): Parts | null {
  const parsed = normalizeCanonicalTarget(target);
  if (parsed === null) return null;
  const hash = parsed.canonical.lastIndexOf("#");
  const path = parsed.canonical.slice(parsed.authority.length + 1, hash);
  return { authority: parsed.authority, path, item: parsed.canonical.slice(hash + 1) };
}

/** `_parse_web_route_url`: a change request or issue URL's parts, or null. */
function webRoute(raw: string): (Parts & { readonly issue: boolean }) | null {
  if (!PRINTABLE.test(raw)) return null;
  const match = WEB_URL.exec(strip(raw));
  if (match === null) return null;
  const [, scheme = "", netloc = "", rawPath = "", route = "", item = ""] = match;
  let host = netloc.toLowerCase();
  const port = scheme.toLowerCase() === "https" ? ":443" : ":80";
  if (host.endsWith(port)) host = host.slice(0, -port.length);
  const authority = validAuthority(host);
  const path = authority === null ? null : validPath(rawPath, authority);
  if (authority === null || path === null) return null;
  return { authority, path, item, issue: route.toLowerCase() === ISSUES };
}

/** A GitHub target in its canonical spelling; any other target as it is. */
export function githubCanonical(target: string): string {
  const parsed = normalizeCanonicalTarget(target);
  return parsed?.authority === "github.com" ? parsed.canonical : target;
}

/** Whether `--ref` names `target`: absent, `PR-N`, the canonical item or its change request URL. */
export function refNamesTarget(target: string, refRaw: unknown): boolean {
  const expected = parts(target);
  if (expected === null) return false;
  if (refRaw === undefined || refRaw === null) return true;
  if (typeof refRaw !== "string") return false;
  if (!isAscii(refRaw)) throw new Defer("Python's Unicode strip and lower decide this --ref");
  const stripped = strip(refRaw);
  if (stripped === "") return false;
  if (stripped === `PR-${expected.item}`) return true;
  const same = (found: Parts) =>
    found.authority === expected.authority &&
    found.path === expected.path &&
    found.item === expected.item;
  const named = parts(stripped);
  if (named !== null) return same(named);
  const url = webRoute(stripped);
  return url !== null && !url.issue && same(url);
}
