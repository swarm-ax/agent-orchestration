// The landing ref key (`orch_forge.landing_ref_key`, `github_receipt_key`, `_legacy_pr_url_key`): the
// labels that name a landing's forge item, as the range read checks `--ref` against the pull request and
// its forge-confirmed linked issues. A label with non-ASCII text defers: Python's Unicode case folding,
// `casefold` and `strip` decide it.
import { strip } from "../../../core/yaml.ts";
import { pythonRegex } from "../../../parity/regex.ts";
import { cleanRef } from "../../../projection/clean-ref.ts";
import { Defer, isAscii } from "../../review/report-text.ts";
import { capRefKey } from "../../review/review-rows.ts";
import { forgeRef, parseForgeItem, policyForgeRepo, policyKey, REPO } from "../forge-item.ts";
import type { ForgeItem } from "../forge-item.ts";

const LEGACY_PR_URL = pythonRegex(
  String.raw`^(https?)://(${REPO})/pull/([1-9][0-9]*)` +
    String.raw`(?:/(?:files|commits|checks|conversation|changes))?/?(?:[?#]\S*)?\Z`,
  "i",
);
const POSITIVE = pythonRegex(String.raw`^[1-9][0-9]*\Z`);
const NUMBERED = pythonRegex(String.raw`^(?:pr-|#)?[0-9]+\Z`, "i");
const DIGITS = pythonRegex(String.raw`^[0-9]+\Z`);
const UNICODE = "Python's Unicode case folding decides this ref label";

/** `_legacy_pr_url_key`: a pull request URL's policy key, `REPO#ITEM`, or null. */
export function legacyPrUrlKey(ref: string): string | null {
  if (!isAscii(ref)) throw new Defer(UNICODE);
  const url = LEGACY_PR_URL.exec(ref);
  if (url === null) return null;
  const port = (url[1] ?? "").toLowerCase() === "https" ? "443" : "80";
  return `${policyForgeRepo(url[2] ?? "", port)}#${url[3] ?? ""}`;
}

/**
 * `github_receipt_key`: for a numeric `github.com/OWNER/NAME#N`, the matcher of its historic slugs
 * (`github.com/ANY/NAME#N`, `github.com-ANY-NAME#N`), which gives the ref in lower case; else null.
 * A ref with non-ASCII text matches none of its own slugs, so it is null too.
 */
export function githubReceiptKey(ref: string): ((label: unknown) => string | null) | null {
  const item = parseForgeItem(ref.toLowerCase());
  const name = item?.repo.split("/")[2];
  if (item === undefined || name === undefined || !POSITIVE.test(item.itemId)) return null;
  // The ref must match its own slug, so only `github.com/OWNER/NAME` itself can: Python's checks
  // for the `github.com/` prefix and the two slashes decide nothing more.
  // `re.ASCII | re.I`: only ASCII letters fold, so a label with other text never matches.
  const slug = pythonRegex(
    String.raw`^github\.com(?:/[a-z0-9_.-]+/|-[a-z0-9_.-]+-)` +
      `${name.replaceAll(".", String.raw`\.`)}#${item.itemId}\\Z`,
    "i",
  );
  const named = forgeRef(item);
  const key = (label: unknown): string | null =>
    typeof label === "string" && isAscii(label) && slug.test(label) ? named : null;
  return key(ref) === null ? null : key;
}

const policyRepo = (item: ForgeItem): string => policyForgeRepo(item.repo, "443");

/** `landing_ref_key(core, forgeRef(target), issues=issues)`: a label's key, the target's ref when it names it. */
export function landingRefKey(
  target: ForgeItem,
  issues: readonly string[],
): (label: unknown) => string | null {
  const ref = forgeRef(target);
  const items = [target, ...issues.flatMap((issue) => parseForgeItem(issue) ?? [])];
  // One namespace, as Python's dict: the cap keys and the casefolded ledger keys.
  const aliases = new Set<string>();
  for (const item of items) {
    const cap = policyRepo(item) === policyRepo(target) ? capRefKey(forgeRef(item)) : undefined;
    if (cap !== undefined) aliases.add(cap);
    const flat = cleanRef(forgeRef(item));
    if (flat?.endsWith(`#${item.itemId}`) === true) aliases.add(flat.toLowerCase());
    for (const route of ["pull", "issues"]) {
      const url = cleanRef(`https://${item.repo}/${route}/${item.itemId}`);
      if (url?.endsWith(`-${item.itemId}`) === true) aliases.add(url.toLowerCase());
    }
  }
  const qualified = new Set(items.map(policyKey));
  const historic = githubReceiptKey(ref);
  const host = target.repo.slice(0, target.repo.indexOf("/"));
  return (label) => {
    if (typeof label !== "string") return null;
    if (!isAscii(label)) throw new Defer(UNICODE);
    const value = strip(label);
    if (historic !== null && historic(value) !== null) return ref;
    const item = parseForgeItem(value);
    if (item !== undefined && qualified.has(policyKey(item))) return ref;
    const url = legacyPrUrlKey(value);
    if (url !== null && qualified.has(url)) return ref;
    // Python skips an `http(s)://` label here, but one never parses on the target's host (`:` is no
    // path character) and no alias holds a `/`, so both ways give the value.
    if (value.includes("/")) {
      const hosted = parseForgeItem(`${host}/${value}`);
      return hosted !== undefined && qualified.has(policyKey(hosted)) ? ref : value;
    }
    if (NUMBERED.test(value)) {
      const number = DIGITS.test(value) ? `PR-${value}` : value;
      const cap = capRefKey(number);
      return cap !== undefined && aliases.has(cap) ? ref : number;
    }
    return aliases.has(value.toLowerCase()) ? ref : value;
  };
}
