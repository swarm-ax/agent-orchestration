import { pythonRegex } from "../../parity/regex.ts";
import { flagStamp } from "../ledger/clock.ts";
import { deferNow } from "../shared/result.ts";
import { filings, get, openRetro, parseRows, recordedIssue, truthy, type Row } from "./ledger.ts";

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
function isLive(marker: Row, request: Request, env: Env): boolean {
  const stamp = get(marker, "ts");
  if (typeof stamp === "number") deferNow("numeric timestamp needs Python");
  if (typeof stamp !== "string" || !DIGIT.test(stamp)) return false;
  const started = Date.parse(flagStamp(NAIVE.test(stamp) ? stamp + "Z" : stamp));
  if (request.now === undefined && env.TZ !== process.env.TZ) deferNow("TZ differs");
  const now = request.now === undefined ? Date.now() : Date.parse(flagStamp(request.now));
  return now - started < RETRO_START_TIMEOUT;
}

/** `_tracking_bound` without repo aliases: a reserved, unreleased group of this claim names the issue. */
function isBound(
  rows: readonly Row[],
  request: Request,
  tracking: string,
  number: string,
): boolean {
  if (tracking.slice(tracking.indexOf("/") + 1) !== request.repo.toLowerCase()) return false;
  const url = `https://github.com/${tracking}/issues/${number}`;
  const refs = new Set([url, `${tracking}#${number}`, `#${number}`].map(cleanRef));
  for (const row of filings(rows, request.repo).values()) {
    const issue = get(row, "issue");
    if (get(row, "claim") !== request.claim || truthy(get(row, "released"))) continue;
    if (typeof issue !== "string") continue;
    if (NON_ASCII.test(issue)) deferNow("issue reference needs Python casefold");
    if (refs.has(issue.toLowerCase())) return true;
  }
  return false;
}

/**
 * `_retro_route` and the part of `route` that needs no GitHub call, as a pure function of the
 * ledger text. Everything that would reach `gh` defers.
 */
export function decide(text: string | undefined, request: Request, env: Env): Outcome {
  const rows = text === undefined ? [] : parseRows(text);
  const marker = openRetro(rows, request.repo);
  if (
    marker === undefined ||
    !isLive(marker, request, env) ||
    get(marker, "claim") !== request.claim
  )
    return action(1, "pass the active retro's --claim before routing upstream");
  const target = forgeRepo(request.target);
  if (target === undefined)
    return action(1, "pass the skill's GitHub owner/repo with --target-repo");
  const match = ISSUE.exec(request.upstream);
  const tracking = forgeRepo(match?.[1]);
  const number = match?.[2];
  if (tracking === undefined || number === undefined)
    return action(1, "pass a full GitHub issue URL");
  if (!isBound(rows, request, tracking, number))
    return action(1, "link the local tracking issue to a reserved group in this retro claim first");
  if (tracking === target)
    return action(1, "pass an upstream repository distinct from the tracking repository");
  const url = `https://github.com/${tracking}/issues/${number}`;
  const recorded = recordedIssue(rows, url, target);
  if (recorded !== undefined) {
    const safe = recorded.replace("https://github.com/", "https://redirect.github.com/");
    return { code: 0, lines: [`ok: routed ${url} upstream to ${safe}`] };
  }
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
