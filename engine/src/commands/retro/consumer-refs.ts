import { posix } from "node:path";

import { pythonRegex } from "../../parity/regex.ts";
import { get, parseRows, readLedger } from "./ledger.ts";
import { forgeRepo } from "./route.ts";

const ISSUE_RE = pythonRegex(
  String.raw`^https://(?:redirect\.)?github\.com/([^/]+/[^/]+)/issues/([1-9][0-9]*)\Z`,
  "i",
);
const REGEX_META_RE = pythonRegex("[.*+?^${}()|[\\]\\\\]", "g");
const CONTROL_RE = pythonRegex(
  String.raw`\x1b\[[0-?]*[ -/]*[@-~]|[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]`,
  "g",
);
const NON_SPACE_RE = pythonRegex(String.raw`\S+`);
const WHITESPACE_RE = pythonRegex(String.raw`\s`);
const SEPARATOR_RE = pythonRegex(String.raw`[\\/]`);
const TRAILING_SEP_RE = pythonRegex(String.raw`[\\/]+\Z`);

const OWNER = String.raw`[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?`;
const PREFIX = String.raw`(?<![A-Za-z0-9_-])_*`;
const SUFFIX = String.raw`(?:\.wiki)?(?:\.git)?(?:_+(?![A-Za-z0-9_-]))?(?![A-Za-z0-9-]|_[A-Za-z0-9_-]|\.[A-Za-z0-9])`;
const URL_PREFIX = String.raw`(?:github\.com/|www\.github\.com/|redirect\.github\.com/|api\.github\.com/repos/|raw\.githubusercontent\.com/|git@github\.com:)`;

function escapeRegex(value: string): string {
  return value.replaceAll(REGEX_META_RE, "\\$&");
}

function repoKey(raw: string): string {
  const trimmed = raw.trim().replace(TRAILING_SEP_RE, "");
  const normalized = posix.normalize(trimmed === "" ? "." : trimmed);
  const tail = normalized.split(SEPARATOR_RE).at(-1);
  return tail !== undefined && tail !== "" ? tail : "unknown";
}

function codepointCompare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function buildPatterns(
  consumers: ReadonlyMap<string, string>,
  names: ReadonlyMap<string, string>,
  target: string,
  targetName: string,
): (readonly [RegExp, string])[] {
  const patterns: (readonly [RegExp, string])[] = [];
  for (const [repo, entry] of [...consumers.entries()].sort((a, b) =>
    codepointCompare(a[0], b[0]),
  )) {
    if (repo === target) continue;
    patterns.push([pythonRegex(PREFIX + escapeRegex(repo) + SUFFIX, "gi"), entry]);
  }
  for (const [name, entry] of [...names.entries()].sort((a, b) => codepointCompare(a[0], b[0]))) {
    if (name === targetName) continue;
    const repo = `${OWNER}/${escapeRegex(name)}`;
    patterns.push([
      pythonRegex(
        `${PREFIX}(?:${URL_PREFIX}${repo}${SUFFIX}|${repo}${SUFFIX}(?=[#@][A-Za-z0-9]))`,
        "gi",
      ),
      entry,
    ]);
  }
  return patterns;
}

function extractToken(text: string, index: number): string {
  const tail = NON_SPACE_RE.exec(text.slice(index))?.[0] ?? "";
  let start = index;
  while (start > 0 && !WHITESPACE_RE.test(text[start - 1] ?? "")) start -= 1;
  return (text.slice(start, index) + tail).replaceAll(CONTROL_RE, "");
}

/**
 * Port of `orch_retro_upstream._check_consumer_refs`.
 * Throws `Error` with the exact Python `ValueError` message if a consumer reference appears.
 */
export function checkConsumerRefs(
  ledgerPath: string,
  tracking: string,
  target: string,
  title: string,
  body: string,
  aliases: Readonly<Record<string, string>>,
): void {
  const consumers = new Map<string, string>([[tracking.toLowerCase(), tracking]]);
  const names = new Map<string, string>();
  const text = readLedger(ledgerPath);
  for (const row of text === undefined ? [] : parseRows(text)) {
    const repo = get(row, "repo");
    if (typeof repo === "string" && repo.trim() !== "") {
      names.set(repoKey(repo).toLowerCase(), repo);
      const full = forgeRepo(repo);
      if (full !== undefined) consumers.set(full, repo);
    }
    const ref = get(row, "ref");
    if (get(row, "event") === "retro-upstream" && typeof ref === "string") {
      const match = ISSUE_RE.exec(ref);
      const full = match === null ? undefined : forgeRepo(match[1]);
      if (full !== undefined) consumers.set(full, full);
    }
  }
  const aliasPairs = Object.entries(aliases)
    .filter(([key, value]) => key.trim() !== "" && value.trim() !== "")
    .map(([key, value]) => [repoKey(key).toLowerCase(), repoKey(value).toLowerCase()] as const);
  for (;;) {
    const before = names.size;
    for (const [oldName, newName] of aliasPairs) {
      const oldEntry = names.get(oldName);
      if (oldEntry !== undefined && !names.has(newName)) names.set(newName, oldEntry);
      const newEntry = names.get(newName);
      if (newEntry !== undefined && !names.has(oldName)) names.set(oldName, newEntry);
    }
    if (names.size === before) break;
  }
  const targetLower = target.toLowerCase();
  const patterns = buildPatterns(consumers, names, targetLower, repoKey(targetLower).toLowerCase());
  for (const [field, value] of [
    ["title", title],
    ["body", body],
  ] as const) {
    for (const [pattern, entry] of patterns) {
      pattern.lastIndex = 0;
      const match = pattern.exec(value);
      if (match !== null) {
        const token = extractToken(value, match.index);
        throw new Error(
          `remove ${token} (ledger entry: ${entry}) from the upstream issue ${field} in --issue-body, ` +
            "then retry the same retro-check command",
        );
      }
    }
  }
}
