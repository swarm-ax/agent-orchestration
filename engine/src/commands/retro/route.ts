import { pythonRegex } from "../../parity/regex.ts";
import { PyFloat, PyInt, type PyObject } from "../landing/forge/py-json.ts";
import { pyTruthy } from "../landing/forge/py-value.ts";
import { flagStamp } from "../ledger/clock.ts";
import { deferNow } from "../shared/result.ts";
import { readUpstreamRows } from "./upstream-rows.ts";

export type Request = {
  repo: string;
  claim: string;
  upstream: string;
  target: string | undefined;
  upstreamIssue: string | undefined;
  now: string | undefined;
  /** `--assets` was passed, which names a ledger location as the assets variable does. */
  named: boolean;
};

/** What the oracle prints and the exit code it returns. */
export type Outcome = { code: number; lines: string[] };

type Env = Readonly<Record<string, string | undefined>>;

const RETRO_START_TIMEOUT = 6 * 3_600_000;
const ISSUE = pythonRegex(
  String.raw`^https://(?:redirect\.)?github\.com/([^/]+/[^/]+)/issues/([1-9][0-9]*)\Z`,
  "i",
);
const FORGE = pythonRegex(String.raw`^[a-z0-9][a-z0-9-]*/[a-z0-9_.-]+\Z`, "i");
const NAIVE = pythonRegex(String.raw`^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\Z`);
const DIGIT = pythonRegex(String.raw`^[0-9]`);
const UNSAFE = pythonRegex(String.raw`[^A-Za-z0-9._#:-]+`);
const EDGE = pythonRegex(String.raw`^-+|-+\Z`);
const ISSUE_NUMBER = pythonRegex(String.raw`^[1-9][0-9]*\Z`);
const NON_ASCII = pythonRegex(String.raw`[^\x00-\x7f]`);

const action = (code: number, text: string): Outcome => ({ code, lines: ["action: " + text] });

/** `_forge_repo`: a lower-cased `owner/name`, or undefined. */
export function forgeRepo(value: string | undefined): string | undefined {
  if (value === undefined || !FORGE.test(value)) return undefined;
  const name = value.split("/")[1];
  return name === "." || name === ".." ? undefined : value.toLowerCase();
}

export function trackingRepo(issue: string): string | undefined {
  return forgeRepo(ISSUE.exec(issue)?.[1])?.split("/")[1];
}

/** `_clean_ref` for the plain ASCII references built here. */
function cleanRef(ref: string): string {
  const joined = ref.split(UNSAFE).join("-");
  return joined.split(EDGE).join("").slice(0, 64) || "item";
}

/** `_live_retro_start`: the marker started within six hours of now. */
function isLive(marker: PyObject, request: Request, env: Env, wall: number): boolean {
  const stamp = marker.get("ts");
  if (!pyTruthy(stamp)) return false;
  if (typeof stamp === "number" || stamp instanceof PyFloat || stamp instanceof PyInt)
    deferNow("numeric timestamp needs Python");
  if (typeof stamp !== "string" || !DIGIT.test(stamp)) return false;
  const started = Date.parse(flagStamp(NAIVE.test(stamp) ? stamp + "Z" : stamp));
  if (request.now === undefined && env.TZ !== process.env.TZ) deferNow("TZ differs");
  const now = request.now === undefined ? wall : Date.parse(flagStamp(request.now));
  return now - started < RETRO_START_TIMEOUT;
}

/** `_tracking_bound` without repo aliases: a reserved, unreleased group of this claim names the issue. */
function isBound(
  filings: ReadonlyMap<string, PyObject>,
  request: Request,
  tracking: string,
  number: string,
): boolean {
  if (tracking.slice(tracking.indexOf("/") + 1) !== request.repo.toLowerCase()) return false;
  const url = `https://github.com/${tracking}/issues/${number}`;
  const refs = new Set([url, `${tracking}#${number}`, `#${number}`].map(cleanRef));
  for (const row of filings.values()) {
    const issue = row.get("issue");
    if (row.get("claim") !== request.claim || pyTruthy(row.get("released"))) continue;
    if (typeof issue !== "string") continue;
    if (NON_ASCII.test(issue)) deferNow("issue reference needs Python casefold");
    if (refs.has(issue.toLowerCase())) return true;
  }
  return false;
}

function issueRef(value: string) {
  const match = ISSUE.exec(value);
  const repo = forgeRepo(match?.[1]);
  const number = match?.[2];
  if (repo === undefined || number === undefined) return undefined;
  return { repo, number, url: `https://github.com/${repo}/issues/${number}` };
}

export function trackingRepoKey(upstream: string): string | undefined {
  return issueRef(upstream)?.repo.split("/")[1];
}

function recordedOutcome(url: string, recorded: string, prefix: string | undefined): Outcome {
  if (!ISSUE_NUMBER.test(recorded.slice(prefix?.length)))
    deferNow("recorded issue is not a plain issue URL");
  const safe = recorded.replace("https://github.com/", "https://redirect.github.com/");
  return { code: 0, lines: [`ok: routed ${url} upstream to ${safe}`] };
}

/** The local decisions of `_retro_route`, over the ordered segments under its lock. */
export function decide(ledger: string, request: Request, env: Env, wall: number): Outcome {
  if (NON_ASCII.test(request.target ?? "") || NON_ASCII.test(request.upstream))
    deferNow("issue reference needs Python casefold");
  const target = forgeRepo(request.target);
  const tracking = issueRef(request.upstream);
  const prefix = target === undefined ? undefined : `https://github.com/${target}/issues/`;
  const { marker, filings, recorded } = readUpstreamRows(
    ledger,
    request.repo,
    tracking?.url,
    prefix,
  );
  if (
    marker === undefined ||
    !isLive(marker, request, env, wall) ||
    marker.get("claim") !== request.claim
  )
    return action(1, "pass the active retro's --claim before routing upstream");
  if (target === undefined)
    return action(1, "pass the skill's GitHub owner/repo with --target-repo");
  if (tracking === undefined) return action(1, "pass a full GitHub issue URL");
  const { repo, number, url } = tracking;
  if (!isBound(filings, request, repo, number))
    return action(1, "link the local tracking issue to a reserved group in this retro claim first");
  if (repo === target)
    return action(1, "pass an upstream repository distinct from the tracking repository");
  if (recorded !== undefined) return recordedOutcome(url, recorded, prefix);
  if (request.upstreamIssue === undefined)
    return action(
      0,
      `obtain owner approval on ${url} before filing to ${target}; then rerun with --upstream-issue URL`,
    );
  const located = request.named || (env.AGENT_ORCHESTRATION_ASSETS ?? "") !== "";
  if (request.now !== undefined && !located) {
    const reason =
      "--now and no explicit ledger location; to record it, rerun with --ledger <ledger.jsonl>";
    const refusal = action(1, "pass --ledger or --assets before routing an upstream issue");
    return { code: 1, lines: ["note: ledger write skipped with " + reason, ...refusal.lines] };
  }
  return deferNow("filing upstream calls GitHub");
}
