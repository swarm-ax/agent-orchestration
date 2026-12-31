import { parseForgeItem } from "../commands/landing/forge-item.ts";
import { legacyPrUrlKey } from "../commands/landing/forge/ref-key.ts";
import { landingRemoteRepo } from "../commands/landing/forge/remotes.ts";
import { splitLines, strip } from "../core/yaml.ts";
import { pythonRegex } from "../parity/regex.ts";
import { gitAnswer } from "./checkout.ts";
import { handbackCheckout } from "./handback-checkout.ts";
import type { ReportRequest } from "./handback-report.ts";
import { deferNow, type LedgerEnv } from "./types.ts";

const PR = String.raw`(?P<url>https?://(?P<repo>[^\s<>/?#]{1,255}/[^\s<>:?#]{1,1024}?)/(?:-/)?(?:pull|pulls|merge_requests|pull-requests|pullrequest)/[1-9][0-9]{0,18}(?![\w-]))`;
const HEAD = String.raw`(?<![\w-])head(?:[ \t]+|:[ \t]*)`;
const SHA = String.raw`[0-9a-f]{7,40}(?![0-9a-f-])`;
const delivery = pythonRegex(
  String.raw`${PR}(?:,[ \t]*${HEAD}(?P<pr_head>${SHA}))?|${HEAD}(?P<head>${SHA})`,
  "i",
);
const finalLine = pythonRegex(String.raw`^PR ${PR}, head ${SHA}(?:,.*)?\Z`, "i");
const ascii = pythonRegex(String.raw`^[\x20-\x7e]*\Z`);
type Match = { url: string | undefined; repo: string; sha: string | undefined };
type Delivery = { matches: Match[]; finals: [string, string][] };

function scan(text: string): Delivery {
  const found: Delivery = { matches: [], finals: [] };
  for (const line of splitLines(text)) {
    const final = finalLine.exec(strip(line));
    if (final !== null) found.finals.push([final[2] ?? "", final[0]]);
    // `finditer`: `split` returns each match's four groups between the unmatched pieces.
    const parts = line.split(delivery);
    for (let at = 1; at < parts.length; at += 5) {
      const [url, repo, prHead, head] = parts.slice(at, at + 4);
      found.matches.push({ url, repo: repo ?? "", sha: (prHead ?? head)?.toLowerCase() });
    }
  }
  return found;
}

/** Repository named by the CLI, the item, or the checkout, in that order. */
function expectedRepo(env: LedgerEnv, request: ReportRequest): string {
  const explicit = request.repo ?? "";
  if (explicit.includes("/")) {
    const name = explicit.startsWith("https://")
      ? explicit.slice(8)
      : explicit.startsWith("http://")
        ? explicit.slice(7)
        : explicit;
    let end = name.length;
    while (name[end - 1] === "/") end--;
    const repo = name.slice(0, end);
    return repo.endsWith(".git") ? repo.slice(0, -4) : repo;
  }
  const item = parseForgeItem(request.ref);
  if (item !== undefined) return item.repo;
  const pr = legacyPrUrlKey(request.ref);
  if (pr !== null) return pr.slice(0, pr.lastIndexOf("#"));
  const { cwd: root } = handbackCheckout(env, request.repoDir);
  for (const remote of ["upstream", "origin"]) {
    const url = gitAnswer(env, root, ["remote", "get-url", "--", remote]);
    const identity = url === undefined ? null : landingRemoteRepo(url);
    if (identity !== null && matches(identity, explicit)) return identity;
  }
  return explicit || (request.expectPr ? (request.ledgerRepo(root) ?? "") : "");
}

function matches(urlRepo: string, expected: string): boolean {
  const name = urlRepo.toLowerCase();
  if (!ascii.test(urlRepo) || !ascii.test(expected)) deferNow("non-ASCII repository URL");
  if (expected === "") return true;
  const folded = expected.toLowerCase();
  if (!expected.includes("/")) return name.slice(name.lastIndexOf("/") + 1) === folded;
  return name === folded || name.slice(name.indexOf("/") + 1) === folded;
}

type Delivered = { urls: string[]; shas: string[]; final: string | undefined };

/** `_delivery` over the URLs of the expected repository; only printable ASCII is decided here. */
export function delivered(
  env: LedgerEnv,
  request: ReportRequest,
  texts: readonly string[],
): Delivered {
  const scans = texts.map(scan);
  const found = {
    matches: scans.flatMap((entry) => entry.matches),
    finals: scans.flatMap((entry) => entry.finals),
  };
  const named = found.finals.length > 0 || found.matches.some((match) => match.url !== undefined);
  const expected = named ? expectedRepo(env, request) : "";
  // A URL of another repository drops its whole match, the head that follows it included.
  const kept = found.matches.filter(
    (match) => match.url === undefined || matches(match.repo, expected),
  );
  const urls = kept.flatMap((match) => (match.url === undefined ? [] : [match.url]));
  const shas = kept.flatMap((match) => (match.sha === undefined ? [] : [match.sha]));
  const final = found.finals.findLast(([repo]) => matches(repo, expected))?.[1];
  if (![...urls, final ?? ""].every((value) => ascii.test(value))) deferNow("non-ASCII delivery");
  return { urls, shas, final };
}

export function intakeExpectedRepo(env: LedgerEnv, request: ReportRequest, text: string): string {
  const found = scan(text);
  return found.finals.length > 0 || found.matches.some((match) => match.url !== undefined)
    ? expectedRepo(env, request)
    : "";
}
