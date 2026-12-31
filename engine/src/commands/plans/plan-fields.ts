import { pyStrip } from "../../commands-plans/types.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { deferNow } from "../shared/result.ts";
import type { Plan } from "./plan-file.ts";

const HEADING = pythonRegex(String.raw`^(#{1,6})\s+(.*?)\s*#*\s*\Z`);
const FIELD = pythonRegex(
  String.raw`^\s*(?:[-*]\s+)?(?:\*\*)?([a-z][a-z /_-]*?)(?:\*\*)?\s*:\s*(?:\*\*)?(.*)\Z`,
  "i",
);
const LIST_ITEM = pythonRegex(String.raw`^\s*[-*]\s+(.+)\Z`);

/** `_plan_fields`: the values filed under each alias, from `key: value` lines and bullets below them. */
export function planFields(
  lines: readonly string[],
  aliases: ReadonlyMap<string, string>,
): Map<string, string[]> {
  const values = new Map<string, string[]>();
  const add = (key: string, value: string): void =>
    void values.set(key, [...(values.get(key) ?? []), value]);
  let [section, indent, listIndent] = [
    undefined as string | undefined,
    -1,
    undefined as number | undefined,
  ];
  for (const line of lines) {
    const heading = HEADING.exec(line);
    if (heading !== null) {
      [section, indent, listIndent] = [
        aliases.get((heading[2] ?? "").toLowerCase()),
        -1,
        undefined,
      ];
      continue;
    }
    const depth = line.length - pyStrip(line, false).length;
    const field = FIELD.exec(line);
    const key = field === null ? undefined : aliases.get((field[1] ?? "").toLowerCase());
    const entry = LIST_ITEM.exec(line);
    if (field !== null && key !== undefined) {
      [section, indent, listIndent] = [key, depth, undefined];
      if (pyStrip(field[2] ?? "") !== "") add(key, pyStrip(field[2] ?? ""));
    } else if (section !== undefined && depth > indent && entry !== null) {
      listIndent ??= depth;
      if (depth === listIndent) add(section, pyStrip(entry[1] ?? ""));
    } else if (pyStrip(line) !== "" && depth <= indent) section = undefined;
  }
  return values;
}

const REPO = String.raw`[a-z0-9][a-z0-9-]*/[a-z0-9_.-]+`;
const FORGE = pythonRegex(String.raw`^${REPO}\Z`, "i");
const TICKS = pythonRegex("^`+|`+$", "g");
const REPO_FIELDS = new Map([
  ["repo", "repo"],
  ["forge repo", "repo"],
  ["repository", "repo"],
]);

/** `_forge_repo`: a lower-cased `owner/name`, or undefined. */
export function forgeRepo(value: string): string | undefined {
  const name = value.split("/")[1];
  return FORGE.test(value) && name !== "." && name !== ".." ? value.toLowerCase() : undefined;
}

/** The Repo value `_plan_repo` interprets, including its Markdown backticks. */
export function planRepoText(plan: Pick<Plan, "plain" | "span">): string | undefined {
  return planFields(plan.plain.slice(0, plan.span?.[1] ?? 0), REPO_FIELDS)
    .get("repo")
    ?.at(-1);
}

/** `_plan_repo`: the last Repo field before the end of Current state, else `board.default_repo`. */
export function planRepo(
  plan: Pick<Plan, "plain" | "span">,
  fallback: string | undefined,
): string | undefined {
  const last = planRepoText(plan)?.replace(TICKS, "");
  return (last === undefined ? undefined : forgeRepo(last)) ?? fallback;
}

// `orch_item_refs._FORGE_REF` and `_FORGE_MD_LINK`: a link's target names the repo, not its label.
const FORGE_REF = pythonRegex(
  String.raw`(?<![\w./-])(?:https://github\.com/(?P<url>${REPO})/(?:issues|pull)/|(?:(?P<repo>${REPO})\s*)?#)(?P<first>[0-9]+)(?:\s*[-–—]\s*#?(?P<last>[0-9]+))?`,
  "ig",
);
const MD_LINK = pythonRegex(
  String.raw`\[[^\]\n]*\]\((https://github\.com/${REPO}/(?:issues|pull)/[0-9]+[^\s()]*)\)`,
  "ig",
);

/**
 * `_decision_keys`: the stripped Ref text, or every forge issue it names as `<repo>#<n>`. A number
 * without a repo, past ten digits or in a range wider than the batch size names nothing. `batch` is
 * undefined when the assets set it, and a range then defers. Groups 1-4: url, repo, first, last.
 */
export function decisionKeys(
  raw: string,
  repo: string | undefined,
  batch: number | undefined,
): Set<string> {
  const text = pyStrip(raw);
  const found = [...text.replace(MD_LINK, "$1").matchAll(FORGE_REF)];
  if (found.length === 0) return new Set(text === "" ? [] : [`text:${text}`]);
  const keys = new Set<string>();
  for (const match of found) {
    const named = match[1] ?? match[2];
    const owner = named === undefined ? repo : forgeRepo(named);
    const [low = "", high = low] = [match[3], match[4]];
    if (low.length > 10 || high.length > 10 || owner === undefined) continue;
    const [first, last] = [Number(low), Number(high)];
    if (first < 1 || last < first || last >= 2 ** 31) continue;
    if (last > first && batch === undefined) deferNow("board.forge_batch_size is set");
    if (last - first >= (batch ?? 1)) continue;
    for (let n = first; n <= last; n++) keys.add(`${owner}#${n}`);
  }
  return keys;
}

/** `_forge_matches`: every ref of `text`, its link targets read first. Groups 1-4: url, repo, first, last. */
export const forgeHits = (text: string): RegExpExecArray[] => [
  ...text.replace(MD_LINK, "$1").matchAll(FORGE_REF),
];

/** `_forge_refs` (orch_item_refs.py): every `repo#n` in `text`, and whether every ref resolved. */
export function forgeRefs(
  text: string,
  fallback: string | undefined,
  limit: number,
  issuesOnly = false,
): { refs: Set<string>; complete: boolean } {
  const refs = new Set<string>();
  let complete = true;
  for (const m of text.replace(MD_LINK, "$1").matchAll(FORGE_REF)) {
    // The backlog ranking leaves pull request URLs out.
    if (issuesOnly && m[1] !== undefined && m[0].toLowerCase().includes("/pull/")) continue;
    const repo = forgeRepo(m[1] ?? m[2] ?? fallback ?? "");
    const [lo = "", hi = lo] = [m[3], m[4]];
    const [a, b] = [Number(lo), Number(hi)];
    const bad =
      lo.length > 10 || hi.length > 10 || repo === undefined || !(0 < a && a <= b && b < 2 ** 31);
    if (bad || b - a >= limit) complete = false;
    else for (let n = a; n <= b; n++) refs.add(`${repo}#${n}`);
  }
  return { refs, complete };
}
