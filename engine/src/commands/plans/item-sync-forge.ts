import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, realpathSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";

import { pythonRegex } from "../../parity/regex.ts";
import { cellOf, extraColumns, afterIds } from "./item-meta.ts";
import { storedTags } from "./item-threads.ts";
import { forgeRepo, planRepo } from "./plan-fields.ts";
import type { Plan, PlansEnv } from "./plan-file.ts";
import { stateKind, type Layout } from "./table.ts";

const REPO = String.raw`[a-z0-9][a-z0-9-]*/[a-z0-9_.-]+`;
const FORGE_REF = pythonRegex(
  String.raw`(?<![\w./-])(?:https://github\.com/(?P<url>${REPO})/(?:issues|pull)/|(?:(?P<repo>${REPO})\s*)?#)(?P<first>[0-9]+)(?:\s*[-–—]\s*#?(?P<last>[0-9]+))?`,
  "ig",
);
const MD_LINK = pythonRegex(
  String.raw`\[[^\]\n]*\]\((https://github\.com/${REPO}/(?:issues|pull)/[0-9]+[^\s()]*)\)`,
  "ig",
);
const WAITING_FOR_REVIEW = pythonRegex(
  String.raw`\b(?:awaiting|wait(?:ing)? for) (?:a )?review(?=\s*(?:$|[).,;]))`,
  "ig",
);
const STATE_BLOCKER = pythonRegex(
  String.raw`\b(?:after|awaiting|blocked|depend(?:s|ent)? on|dependency|prerequisite|requires|until|wait(?:ing)? (?:for|on))\b`,
  "i",
);
const DROPPED = pythonRegex(String.raw`^\s*dropped\b`, "i");
const ARRAY_INDEX = pythonRegex(String.raw`^(?:0|[1-9][0-9]*)\Z`);
const FORGE_STATES = new Set(["open", "closed", "merged"]);
const FORGE_TIMEOUT_MS = 10_000;
const FORGE_MAX_BUFFER = 64 * 1024 * 1024;

export type Wanted = Map<string, Set<number>>;
const asObj = (v: unknown): Record<string, unknown> | undefined =>
  typeof v === "object" && v !== null && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : undefined;

function addPair(wanted: Wanted, repo: string, n: number): void {
  let set = wanted.get(repo);
  if (set === undefined) wanted.set(repo, (set = new Set()));
  set.add(n);
}

function parseRefRange(
  m: RegExpExecArray,
  fallback: string | undefined,
  limit: number,
): [string, number, number] | undefined {
  const repo = forgeRepo(m[1] ?? m[2] ?? fallback ?? "");
  const [low, high] = [m[3] ?? "", m[4] ?? m[3] ?? ""];
  const [first, last] = [Number(low), Number(high)];
  if (low.length > 10 || high.length > 10 || repo === undefined) return undefined;
  if (first < 1 || last < first || last >= 2 ** 31 || last - first >= limit) return undefined;
  return [repo, first, last];
}

function collectRowRefs(
  raw: string,
  fallback: string | undefined,
  limit: number,
  done: boolean,
  wanted: Wanted,
  active: Wanted,
): boolean {
  let [ok, hasRefs] = [true, false];
  for (const m of raw.replaceAll(MD_LINK, "$1").matchAll(FORGE_REF)) {
    const range = parseRefRange(m, fallback, limit);
    if (range === undefined) {
      ok = false;
      continue;
    }
    hasRefs = true;
    const [repo, first, last] = range;
    for (let n = first; n <= last; n++) {
      addPair(wanted, repo, n);
      if (!done) addPair(active, repo, n);
    }
  }
  return !done && (!ok || hasRefs);
}

function rowDoneFlag(
  row: Layout["rows"][number],
  folded: Parameters<typeof stateKind>[1],
): boolean | undefined {
  if (!row.wide) return undefined;
  const kind = stateKind(row.state, folded);
  if (kind === undefined || kind === "blocked") return undefined;
  const done = kind === "done" && !DROPPED.test(row.state);
  if (kind === "done" && !done) return undefined;
  if (!done && STATE_BLOCKER.test(row.state.replaceAll(WAITING_FOR_REVIEW, ""))) return undefined;
  return done;
}

export function collectPlanRefs(
  plan: Plan,
  layout: Layout | undefined,
  defaultRepo: string | undefined,
  folded: Parameters<typeof stateKind>[1],
  limit: number,
): { wanted: Wanted; active: Wanted; incomplete: boolean } {
  const fallback = plan.span === undefined ? undefined : planRepo(plan, defaultRepo);
  const cols = layout?.columns ?? new Map<string, number>();
  const [wanted, active]: [Wanted, Wanted] = [new Map(), new Map()];
  let incomplete = false;
  for (const row of layout?.rows ?? []) {
    const done = rowDoneFlag(row, folded);
    if (done === undefined) continue;
    if (collectRowRefs(cellOf(row, cols, "ref"), fallback, limit, done, wanted, active))
      incomplete = true;
  }
  return { wanted, active, incomplete };
}

export function forgeAssetsPath(env: PlansEnv): string | undefined {
  const abs = resolve(env.cwd, env.assetsPath);
  return existsSync(abs) ? abs : undefined;
}

export function forgeCachePath(env: PlansEnv): string {
  const abs = resolve(env.cwd, env.assetsPath);
  return join(dirname(existsSync(abs) ? realpathSync(abs) : abs), ".forge-states.json");
}

export function checkCacheAbsentLocked(cache: string, env: PlansEnv): boolean {
  if (existsSync(cache)) return false;
  try {
    mkdirSync(dirname(cache), { recursive: true });
  } catch {
    return true;
  }
  const lock = spawnSync(
    "flock",
    ["-x", "-n", `${cache}.lock`, "/bin/sh", "-c", 'test ! -e "$1"', "sh", cache],
    { env: env.env, stdio: "ignore", timeout: 5_000 },
  );
  return lock.error === undefined && lock.status === 0;
}

export function githubStates(
  repo: string,
  numbers: readonly number[],
  env: PlansEnv,
): boolean | "defer" {
  const [owner, name] = repo.split("/");
  if (owner === undefined || name === undefined) return false;
  const fields = numbers
    .map(
      (n) =>
        `r${n}: issueOrPullRequest(number:${n}) { ... on Issue { issueState: state createdAt body } ... on PullRequest { pullState: state } }`,
    )
    .join(" ");
  const query = `query($owner:String!,$name:String!) { repository(owner:$owner,name:$name) { ${fields} } }`;
  const res = spawnSync(
    "gh",
    [
      "api",
      "graphql",
      "--hostname",
      "github.com",
      "-f",
      `query=${query}`,
      "-f",
      `owner=${owner}`,
      "-f",
      `name=${name}`,
    ],
    {
      env: { ...env.env, GH_PROMPT_DISABLED: "1" },
      timeout: FORGE_TIMEOUT_MS,
      maxBuffer: FORGE_MAX_BUFFER,
      stdio: ["ignore", "pipe", "ignore"],
      encoding: "utf8",
    },
  );
  if (res.error !== undefined)
    return (res.error as NodeJS.ErrnoException).code === "ENOENT" ? false : "defer";
  if (!res.stdout) return false;
  let nodes: Record<string, unknown> | undefined;
  try {
    nodes = asObj(asObj(asObj(JSON.parse(res.stdout))?.data)?.repository);
  } catch {
    return false;
  }
  return numbers.some((n) => {
    const obj = asObj(nodes?.[`r${n}`]);
    const state = obj?.pullState ?? obj?.issueState;
    return typeof state === "string" && FORGE_STATES.has(state.toLowerCase());
  });
}

function escapeNonAscii(text: string): string {
  let out = "";
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    out += code >= 0x80 ? `\\u${code.toString(16).padStart(4, "0")}` : text[i];
  }
  return out;
}

/** Python `json.dumps(value)` with default `ensure_ascii=True` and `(", ", ": ")`. */
function pyJsonAscii(value: unknown): string {
  if (value === null) return "null";
  if (typeof value === "boolean" || typeof value === "number") return JSON.stringify(value);
  if (typeof value === "string") return escapeNonAscii(JSON.stringify(value));
  if (Array.isArray(value)) return `[${value.map(pyJsonAscii).join(", ")}]`;
  return `{${Object.entries(value as Record<string, unknown>)
    .map(([k, v]) => `${pyJsonAscii(k)}: ${pyJsonAscii(v)}`)
    .join(", ")}}`;
}

export function planReceipt(
  plan: Plan,
  layout: Layout | undefined,
  active: Wanted,
  incomplete: boolean,
): string | undefined {
  const extra = layout === undefined ? new Map<string, number>() : extraColumns(layout);
  const cols = layout?.columns ?? new Map<string, number>();
  const observations = [...active.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .flatMap(([repo, nums]) =>
      [...nums].sort((a, b) => a - b).map((n) => [repo, n, null] as const),
    );
  const items = [];
  for (const row of layout?.rows ?? []) {
    const threads = afterIds(cellOf(row, extra, "threads"));
    const tags = storedTags(cellOf(row, extra, "thread_harnesses"), threads);
    for (const key of tags.keys()) {
      if (ARRAY_INDEX.test(key)) return undefined;
    }
    items.push({
      id: row.id,
      state: row.state,
      ref: cellOf(row, cols, "ref"),
      owner: cellOf(row, cols, "owner"),
      threads,
      thread_harnesses: Object.fromEntries(tags),
    });
  }
  const receipt: Record<string, unknown> = {
    plan: basename(plan.path),
    items,
    observations,
    incomplete,
  };
  receipt.id = `plan-${createHash("sha256")
    .update(pyJsonAscii([receipt]))
    .digest("hex")
    .slice(0, 32)}`;
  return `plan receipt: ${JSON.stringify(receipt)}`;
}
