import { isDict, type PyJson, type PyObject } from "../landing/forge/py-json.ts";
// `orch_issue_flow.board_lines` over the forge cache. A live fetch and its cache write defer.
import { deferNow } from "../shared/result.ts";
import { cachedFlows, observation, type Observation } from "./issue-flow-cache.ts";
import { manualLine } from "./issue-flow-github.ts";
import { issueFlowRepositories, type RepositoryInput } from "./issue-flow-repo.ts";
import { DAY_MICROS, EPOCH_ORDINAL } from "./issue-flow-summary.ts";
export { deferNow } from "../shared/result.ts";
export { githubCommand, githubIssuePages, manualLine } from "./issue-flow-github.ts";
export { issueFlowRepositories } from "./issue-flow-repo.ts";
export {
  DAY_MICROS,
  EPOCH_ORDINAL,
  stampMicros,
  summarizeIssueFlow,
} from "./issue-flow-summary.ts";

const asDict = (value: PyJson | undefined): PyObject => (isDict(value) ? value : new Map());

const whole = (value: PyJson | undefined): number =>
  typeof value === "number" && Number.isSafeInteger(value)
    ? value
    : deferNow("a cached issue flow count needs Python");
const table = (value: PyJson | undefined): PyObject =>
  isDict(value) ? value : deferNow("a cached issue flow summary needs Python");

export function flowCounts(counts: PyObject, separator: string, total = false): string {
  const labels = [
    ["opened", "opened"],
    ["closed", "closed"],
    ["open", total ? "open total" : "open"],
  ] as const;
  const part = ([key, label]: readonly [string, string]) =>
    `${counts.has(key) ? whole(counts.get(key)) : 0} ${label}`;
  return labels.map(part).join(separator);
}

// Python compares code points, while JS compares UTF-16 units. A shared prefix has
// the same unit length in each string, including when a character takes two units.
function priorityOrder(a: string, b: string): number {
  let at = 0;
  while (at < a.length && at < b.length) {
    const left = a.codePointAt(at) ?? 0;
    const right = b.codePointAt(at) ?? 0;
    if (left !== right) return left - right;
    at += left > 0xffff ? 2 : 1;
  }
  return a.length - b.length;
}

function summaryLines(repo: string, summary: PyObject): string[] {
  const totals = table(summary.get("totals"));
  const get = (key: string): number => (totals.has(key) ? whole(totals.get(key)) : 0);
  const net = whole(get("opened") - get("closed"));
  const trend = net > 0 ? `+${net}` : String(net);
  const lines = [`issue flow ${repo} (7d): ${flowCounts(totals, " | ", true)} | net ${trend}`];
  const priorities = table(summary.get("priorities"));
  const names = [...priorities.keys()];
  const parts = names
    .sort(priorityOrder)
    .map((name) => `${name} ${flowCounts(table(priorities.get(name)), ", ")}`);
  return parts.length === 0 ? lines : [...lines, `  priority: ${parts.join(" | ")}`];
}

export type BoardFlowInput = RepositoryInput &
  Observation & { assetsPath: string; issueGrowthDays: number; cached?: PyObject };
export type BoardFlow = { lines: string[]; actions: string[] };

export function boardLines(input: BoardFlowInput): BoardFlow {
  const result: BoardFlow = { lines: [], actions: [] };
  const repos = issueFlowRepositories(input);
  if (repos.length === 0) return result;
  const days = Math.max(7, input.issueGrowthDays);
  const ordinal = Math.max(1, Math.floor(input.now / DAY_MICROS) + EPOCH_ORDINAL - days);
  const since = new Date((ordinal - EPOCH_ORDINAL) * (DAY_MICROS / 1000)).toISOString();
  const sinceDay = since.slice(0, 10);
  const cache = input.cached ?? cachedFlows(input.assetsPath);
  for (const repo of repos) {
    const summary = observation(asDict(cache.get(repo)), input, days, repo, sinceDay);
    if (summary === undefined) {
      result.lines.push(manualLine(repo, sinceDay));
      continue;
    }
    result.lines.push(...summaryLines(repo, summary));
    const streak = whole(summary.get("streak"));
    if (streak >= input.issueGrowthDays) {
      result.actions.push(
        `${repo} net issue inflow positive for ${streak} consecutive UTC days: ` +
          "bundle minor follow-ups into a cleanup issue, close stale P3 issues, or raise fix parallelism",
      );
    }
  }
  return result;
}
