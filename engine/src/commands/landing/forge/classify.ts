// Which failed forge or adapter queue calls are definite rejections, and which of those mean
// pending required checks (orch_landing: `adapter_queue_rejected`, `is_pending_checks_rejection`).
import { lstrip, strip } from "../../../core/yaml.ts";
import { pythonRegex } from "../../../parity/regex.ts";
import { Defer, pySplit } from "../../review/report-text.ts";
import {
  CalledProcessError,
  DupKeyError,
  PyOSError,
  PyValueError,
  QueueOutcomeUnknown,
} from "./errors.ts";
import { findAll, isBlank, regexSafe, singleLine } from "./forge-text.ts";
import { get, isDict, isList, pyJsonLoads } from "./py-json.ts";
import type { PyJson, PyObject } from "./py-json.ts";

const NEG_WORDS = String.raw`no|not|none|never|neither|nor|without|aren't|isn't|wasn't|weren't|don't|doesn't|didn't|won't|wouldn't|can't|couldn't|shouldn't|haven't|hasn't|hadn't|ain't`;
const PENDING_STATE = String.raw`(?:(?:is|are|remains?|still)\s+(?:currently\s+|still\s+)?(?:pending|expected|in\s+progress|waiting(?:\s+for\s+status)?|queued)|pending|queued)`;
const CHECK_NAME = String.raw`(?!(?:is|are|was|were|and|or|but|yet|ok|good|passed|passing|green|${NEG_WORDS})(?![A-Za-z0-9_./-]))[A-Za-z0-9_./]+(?:-[A-Za-z0-9_./]+)*`;
const NON_PENDING = pythonRegex(
  String.raw`\b(?:forbidden|unauthorized|permission|access\s+denied|not\s+authorized|conflict|not\s+mergeable|merge\s+conflict|` +
    String.raw`out\s+of\s+date|failed|failing|failure|errored|timed\s+out|cancelled|canceled|optional|non[- ]required|advisory|` +
    String.raw`informational|protected\s+branch\s+policy|review(?:s)?\s+required|changes\s+requested|draft|not\s+found|` +
    String.raw`does\s+not\s+exist|rate\s+limit|locked)\b`,
  "i",
);
const NEGATION = pythonRegex(
  String.raw`(?<![A-Za-z0-9_./-])(?:${NEG_WORDS})(?![A-Za-z0-9_./-])`,
  "i",
);
const PENDING_PREFIX = pythonRegex(
  String.raw`^(?:gh:\s*)?(?:HTTP(?:/\d+(?:\.\d+)?)?\s+422(?:\s+Unprocessable\s+Entity)?(?:\s*[:\-]\s*|\s+)|GraphQL(?:\s+error)?\s*[:\-]\s*)*`,
  "i",
);
const PENDING_SUFFIX = pythonRegex(
  String.raw`\s+\((?:HTTP(?:/\d+(?:\.\d+)?)?\s+422|enqueuePullRequest)\)\Z`,
  "i",
);
const GH_REQUIRED_CHECK = pythonRegex(
  String.raw`^gh:[ \t]+Pull[ \t]+request[ \t]+Required[ \t]+status[ \t]+check[ \t]+"${CHECK_NAME}"[ \t]+is[ \t]+expected\.?\Z`,
  "i",
);
const PENDING_REJECT = pythonRegex(
  String.raw`^(?:(?:required\s+(?:status\s+)?checks?\s+(?:${PENDING_STATE}(?:\s*[\u2014-]\s*waiting\s+for\s+status)?|` +
    String.raw`(?:(?:is|are|has|have)\s+)?not\s+(?:yet\s+)?(?:complete|completed|finished|passed|satisfied))` +
    String.raw`|required\s+(?:status\s+)?checks?\s*[:\u2014-]\s*(?:pending|in\s+progress|queued)` +
    String.raw`|(?:pull\s+request\s+)?required\s+(?:status\s+)?check\s+(?:${CHECK_NAME}|\"${CHECK_NAME}\")\s+${PENDING_STATE}` +
    String.raw`|waiting\s+for\s+(?:all\s+)?(?:required\s+)?(?:status\s+)?checks?(?:\s+to\s+(?:pass|complete|finish|succeed))?` +
    String.raw`|status\s+checks?\s+(?:(?:is|are)\s+)?(?:still\s+)?(?:pending|queued|in\s+progress|expected|waiting)))\Z`,
  "i",
);
const TRAILING_DOT = pythonRegex(String.raw`\.\Z`);
const HTTP_CODE = pythonRegex(String.raw`\bHTTP(?:/\d+(?:\.\d+)?)?\s+(\d{3})\b`, "i");
const HTTP_STATUS = pythonRegex(String.raw`\bHTTP(?:/\d+(?:\.\d+)?)?\s+([1-5]\d\d)\b`, "i");
const GRAPHQL_LINE = pythonRegex(String.raw`^(?:gh: )?GraphQL: [^\n]+\(enqueuePullRequest\)$`);
const APOSTROPHES = "`\u2018\u2019\u02bc\u2032";
const LEADING_BOMS = pythonRegex("^\ufeff+");
// `re.escape` marks these; the rest of a check name is literal in both engines.
const SPECIAL = "\\^$.|?*+()[]{}";

/** `_is_partial_data`: GraphQL `data` that is not null and holds a non-null field. */
export const isPartialData = (data: PyJson | undefined): boolean =>
  data !== undefined &&
  data !== null &&
  (!isDict(data) || [...data.values()].some((value) => value !== null));

/** `_parse_json_no_partial`: null for an empty stream, false for anything but a clean object. */
export function parseJsonNoPartial(stream: unknown): PyObject | null | false {
  if (typeof stream !== "string" || isBlank(stream)) return null;
  if (lstrip(stream).startsWith("\ufeff")) return false;
  let response: PyJson;
  try {
    response = pyJsonLoads(stream, true, true);
  } catch (error) {
    if (error instanceof PyValueError) return false;
    throw error;
  }
  return isDict(response) && !isPartialData(get(response, "data")) ? response : false;
}

/** `_has_partial_graphql_data`: a stream decodes to partial data or repeats a key. */
export function hasPartialGraphqlData(...streams: readonly unknown[]): boolean {
  for (const stream of streams) {
    if (typeof stream !== "string") continue;
    const cleaned = lstrip(stream).replace(LEADING_BOMS, "");
    if (strip(cleaned) === "") continue;
    let response: PyJson;
    try {
      response = pyJsonLoads(cleaned, true, true);
    } catch (error) {
      if (error instanceof DupKeyError) return true;
      if (error instanceof PyValueError) continue;
      throw error;
    }
    if (isDict(response) && isPartialData(get(response, "data"))) return true;
  }
  return false;
}

/** `_has_non_422_http_code`. */
export const hasNon422HttpCode = (...streams: readonly unknown[]): boolean =>
  streams.some(
    (stream) =>
      typeof stream === "string" &&
      findAll(HTTP_CODE, regexSafe(stream)).some((code) => code !== "422"),
  );

const escapeName = (name: string): string =>
  Array.from(name, (char) => (SPECIAL.includes(char) ? "\\" + char : char)).join("");

/** `re.fullmatch` of a pattern built from input; one too large for V8's regex engine defers. */
function fullMatch(source: string, text: string): boolean {
  try {
    return pythonRegex(source, "i").test(text);
  } catch (error) {
    if (error instanceof SyntaxError) throw new Defer("a known check name too long for a JS regex");
    throw error;
  }
}

/** `_matches_known_pending`. */
function matchesKnownPending(stmt: string, known: Iterable<unknown>): boolean {
  for (const name of known) {
    const cleaned = typeof name === "string" ? strip(name) : "";
    if (cleaned === "") continue;
    const escaped = escapeName(regexSafe(cleaned));
    const source = String.raw`^(?:(?:required\s+(?:status\s+)?)?(?:checks?\s+)?${escaped}(?:\s+${PENDING_STATE}|\s*[:\u2014-]\s*(?:pending|in\s+progress|queued)))\Z`;
    if (fullMatch(source, stmt)) return true;
  }
  return false;
}

/** `_is_pending_text`: one line that unambiguously says required checks are pending. */
export function isPendingText(raw: unknown, known: Iterable<unknown> = []): boolean {
  const text = singleLine(raw);
  const norm = text === null ? "" : regexSafe(pySplit(text).join(" "));
  if (norm === "") return false;
  const unprefixed = strip(norm.replace(PENDING_PREFIX, ""));
  const stmt = strip(strip(unprefixed.replace(TRAILING_DOT, "")).replace(PENDING_SUFFIX, ""));
  if (stmt === "" || NON_PENDING.test(stmt)) return false;
  if (PENDING_REJECT.test(stmt)) return true;
  const plain = Array.from(stmt, (char) => (APOSTROPHES.includes(char) ? "'" : char)).join("");
  return !NEGATION.test(plain) && matchesKnownPending(stmt, known);
}

/** `_graphql_pending_error`: null or false unless the stream holds one pending GraphQL error. */
export function graphqlPendingError(stream: unknown, known: Iterable<unknown>): boolean | null {
  const response = parseJsonNoPartial(stream);
  if (response === null || response === false) return response;
  const errors = get(response, "errors");
  const only = isList(errors) && errors.length === 1 ? errors[0] : undefined;
  if (!isDict(only)) return false;
  const message = get(only, "message");
  return (
    typeof message === "string" && !hasNon422HttpCode(message) && isPendingText(message, known)
  );
}

const hasMessage = (response: PyJson): boolean => {
  const errors = isDict(response) ? get(response, "errors") : undefined;
  return (
    isList(errors) &&
    errors.some((error) => {
      const message = isDict(error) ? get(error, "message") : undefined;
      return typeof message === "string" && strip(message) !== "";
    })
  );
};

/** `adapter_queue_rejected`: the forge definitely refused the queue call (nothing committed). */
export function adapterQueueRejected(exc: unknown): boolean {
  if (exc instanceof PyOSError) return true;
  if (!(exc instanceof CalledProcessError)) return false;
  const err = exc.stderr ?? "";
  const out = exc.stdout ?? "";
  if (hasPartialGraphqlData(out, err)) return false;
  const outObj = parseJsonNoPartial(out);
  if (outObj === false) return false;
  const codes = findAll(HTTP_STATUS, regexSafe(`${err}\n${out}`));
  if (codes.length > 0)
    return new Set(codes).size === 1 && codes[0]?.startsWith("4") === true && codes[0] !== "408";
  const errObj = parseJsonNoPartial(err);
  if (hasMessage(outObj) || hasMessage(errObj)) return true;
  const line = singleLine(err);
  return (
    outObj === null &&
    line !== null &&
    line !== "" &&
    (GRAPHQL_LINE.test(line) || GH_REQUIRED_CHECK.test(regexSafe(line)))
  );
}

/** `is_pending_checks_rejection`: a definite 422 or GraphQL rejection for pending checks. */
export function isPendingChecksRejection(exc: unknown, known: Iterable<unknown> = []): boolean {
  if (exc instanceof QueueOutcomeUnknown) return false;
  if (exc instanceof CalledProcessError) {
    const err = exc.stderr ?? "";
    const out = exc.stdout ?? "";
    if (hasPartialGraphqlData(err, out) || hasNon422HttpCode(err, out)) return false;
    if (!adapterQueueRejected(exc)) return false;
    const outPending = graphqlPendingError(out, known);
    if (outPending === true && isBlank(err)) return true;
    return outPending !== false && isPendingText(err, known);
  }
  if (!(exc instanceof PyValueError)) return false;
  const raw = exc.message;
  return !hasPartialGraphqlData(raw) && !hasNon422HttpCode(raw) && isPendingText(raw, known);
}
