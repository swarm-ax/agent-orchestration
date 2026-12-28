// `orch_issue_flow.repository` and `_repositories`: the repositories the board shows issue flow for.
import { pythonRegex } from "../../parity/regex.ts";
import { parseForgeItem, policyForgeRepo } from "../landing/forge-item.ts";
import { planFields } from "../plans/plan-fields.ts";
import { deferNow } from "../shared/result.ts";

// Python's IGNORECASE `[a-z]` also takes İ, ı, ſ and the Kelvin sign; `iu` takes only the last two.
const forgeName = pythonRegex(String.raw`^[a-z0-9İı][a-z0-9İı-]*/[a-z0-9İı_.-]+\Z`, "i");
const TICKS = pythonRegex("^`+|`+\\Z", "g");
const ALIASES = new Map([
  ["repo", "repo"],
  ["forge repo", "repo"],
  ["repository", "repo"],
]);
const dots = (part: string): boolean => part === "." || part === "..";

export function repository(value: unknown): string | null {
  if (typeof value !== "string") return null;
  if (forgeName.test(value) && !dots(value.split("/")[1] ?? "")) {
    return `github.com/${value.toLowerCase()}`;
  }
  const item = parseForgeItem(`${value}#1`);
  if (item === undefined || item.repo.split("/").some(dots)) return null;
  return policyForgeRepo(item.repo, "443");
}

type FlowRecord = {
  plain: readonly string[];
  span: readonly [number, number] | undefined;
  snapshotRepo?: unknown;
};
export type RepositoryInput = {
  forgeRepo?: string | undefined;
  boardRepo?: string | undefined;
  repo?: string | undefined;
  defaultRepo?: unknown;
  records: readonly FlowRecord[];
};

function recordRepo({ plain, span, snapshotRepo }: FlowRecord, fallback: string | null) {
  const values =
    span === undefined ? undefined : planFields(plain.slice(0, span[1]), ALIASES).get("repo");
  const last = values?.at(-1);
  const fromPlan = last === undefined ? null : repository(last.replace(TICKS, ""));
  return fromPlan ?? repository(snapshotRepo) ?? fallback;
}

export function issueFlowRepositories(input: RepositoryInput): string[] {
  const explicit = [input.forgeRepo, input.boardRepo].find((value) => (value ?? "") !== "");
  if (explicit !== undefined) {
    const found = repository(explicit);
    return found === null ? [] : [found];
  }
  const fallback = repository(input.defaultRepo);
  const repos = new Set(input.records.map((record) => recordRepo(record, fallback)));
  if (repos.size === 0 && fallback !== null) repos.add(fallback);
  const named = [...repos].filter((repo) => repo !== null).sort();
  if (named.length === 0 && (input.repo ?? "") !== "")
    deferNow("the checkout's remotes need Python");
  return named;
}
