// The GitHub side of `orch_issue_flow`: the query command, its manual line and its pages.
import { lstrip } from "../../core/yaml.ts";
import { shellQuote } from "../../supervision/text.ts";
import { JsonDecodeError } from "../landing/forge/errors.ts";
import {
  isDict,
  isList,
  PyFloat,
  pyJsonRawDecode,
  type PyJson,
  type PyObject,
} from "../landing/forge/py-json.ts";
import { pyTruthy } from "../landing/forge/py-value.ts";
import { Defer } from "../review/report-text.ts";
import { deferNow } from "../shared/result.ts";

const QUERY =
  "query($owner: String!, $name: String!, $search: String!, $endCursor: String) { " +
  "repository(owner: $owner, name: $name) { openIssues: issues(states: OPEN) { totalCount } } " +
  "search(type: ISSUE_ADVANCED, query: $search, first: 100, after: $endCursor) { " +
  "issueCount pageInfo { hasNextPage endCursor } nodes { __typename ... on Issue { " +
  "number state createdAt closedAt body labels(first: 100) { nodes { name } } } } } }";

export function githubCommand(repo: string, sinceDay: string): string[] | null {
  const [host, ...path] = repo.split("/");
  const [owner, name] = path;
  if (host !== "github.com" || path.length !== 2) return null;
  const search = `repo:${path.join("/")} is:issue (is:open OR updated:>=${sinceDay})`;
  const fields = [`query=${QUERY}`, `owner=${owner}`, `name=${name}`, `search=${search}`];
  const flags = fields.flatMap((field) => ["-f", field]);
  return ["gh", "api", "graphql", "--hostname", host, "--paginate", ...flags];
}

const ascii = (text: string): boolean => Array.from(text).every((char) => char <= "\x7f");

export function manualLine(repo: string, sinceDay: string): string {
  let query =
    "query the forge for open issues and issues created or closed since " +
    `${sinceDay}T00:00:00+00:00 (exclude pull requests)`;
  const command = githubCommand(repo, sinceDay);
  if (command !== null) {
    if (!command.every(ascii)) deferNow("the manual query needs non-ASCII shell quoting");
    query += ` with ${command.map(shellQuote).join(" ")}`;
  }
  return `issue flow ${repo}: unavailable | ${query}`;
}

class BadPage extends Error {}
const bad = (): never => {
  throw new BadPage();
};
const dict = (value: PyJson | undefined): PyObject => (isDict(value) ? value : bad());
const member = (object: PyObject, key: string): PyJson =>
  object.has(key) ? (object.get(key) ?? null) : bad();
const items = (value: PyJson): readonly PyJson[] => {
  if (isList(value)) return value;
  return value === "" || (isDict(value) && value.size === 0) ? [] : bad();
};
const num = (value: PyJson): number => {
  if (value instanceof PyFloat) return value.value;
  return typeof value === "number" || typeof value === "boolean" ? Number(value) : bad();
};
const numberKey = (value: PyJson): string =>
  JSON.stringify(value === null || typeof value === "string" ? value : num(value));

function issueOf(node: PyObject): PyObject {
  const labels = node.has("labels") ? dict(node.get("labels")) : new Map<string, PyJson>();
  const names = labels.has("nodes") ? items(member(labels, "nodes")) : [];
  const state = member(node, "state");
  const issue = new Map<string, PyJson>();
  issue.set("created_at", member(node, "createdAt"));
  issue.set("closed_at", node.get("closedAt") ?? null);
  issue.set("state", typeof state === "string" ? state.toLowerCase() : bad());
  issue.set("body", node.get("body") ?? null);
  issue.set(
    "labels",
    names.map((label) => member(dict(label), "name")),
  );
  return issue;
}

type Page = { more: boolean; total: PyJson };

function readPage(page: PyJson, issues: Map<string, PyObject>): Page {
  const body = dict(page);
  if (pyTruthy(body.get("errors"))) bad();
  const data = dict(member(body, "data"));
  const search = dict(member(data, "search"));
  const count = num(member(search, "issueCount"));
  if (!(count >= 0 && count <= 1000)) bad();
  const more = pyTruthy(member(dict(member(search, "pageInfo")), "hasNextPage"));
  const open = dict(member(dict(member(data, "repository")), "openIssues"));
  const total = member(open, "totalCount");
  for (const raw of items(member(search, "nodes"))) {
    const node = dict(raw);
    if (member(node, "__typename") !== "Issue") continue;
    issues.set(numberKey(member(node, "number")), issueOf(node));
  }
  return { more, total };
}

function allPages(output: string): PyJson[] {
  const issues = new Map<string, PyObject>();
  let page: Page = { more: true, total: null };
  for (let rest = lstrip(output); rest !== ""; rest = lstrip(rest)) {
    const [value, end] = pyJsonRawDecode(rest);
    rest = rest.slice(end);
    if (!page.more) bad();
    page = readPage(value, issues);
  }
  let open = 0;
  const found: PyJson[] = [];
  for (const issue of issues.values()) {
    if (issue.get("state") === "open") open++;
    found.push(issue);
  }
  if (page.more || num(page.total) !== open) bad();
  return found;
}

export function githubIssuePages(output: string): PyJson[] | undefined {
  try {
    return allPages(output);
  } catch (error) {
    if (error instanceof BadPage || error instanceof JsonDecodeError) return undefined;
    if (error instanceof Defer) deferNow(error.message);
    throw error;
  }
}
