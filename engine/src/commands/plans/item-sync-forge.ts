import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, constants, existsSync, mkdirSync, openSync, realpathSync } from "node:fs";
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
  "i",
);
const STATE_BLOCKER = pythonRegex(
  String.raw`\b(?:after|awaiting|blocked|depend(?:s|ent)? on|dependency|prerequisite|requires|until|wait(?:ing)? (?:for|on))\b`,
  "i",
);
const DROPPED = pythonRegex(String.raw`\s*dropped\b`, "i");
const FORGE_STATES = new Set(["open", "closed", "merged"]);
const FORGE_TIMEOUT_MS = 10_000;

export type Wanted = Map<string, Set<number>>;
const asObj = (v: unknown): Record<string, unknown> | undefined =>
  typeof v === "object" && v !== null && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : undefined;

function addPair(wanted: Wanted, repo: string, n: number): void {
  const set = wanted.get(repo) ?? new Set<number>();
  set.add(n);
  wanted.set(repo, set);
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
  const wanted: Wanted = new Map();
  const active: Wanted = new Map();
  let incomplete = false;
  for (const row of layout?.rows ?? []) {
    const kind = stateKind(row.state, folded);
    const done = kind === "done" && !DROPPED.test(row.state);
    if (!row.wide || kind === undefined || kind === "blocked" || (kind === "done" && !done))
      continue;
    if (!done && STATE_BLOCKER.test(row.state.replace(WAITING_FOR_REVIEW, ""))) continue;
    let [rowComplete, rowHasRefs] = [true, false];
    const raw = cellOf(row, cols, "ref");
    for (const match of raw.replaceAll(MD_LINK, "$1").matchAll(FORGE_REF)) {
      const named = match[1] ?? match[2] ?? fallback;
      const repo = named === undefined ? undefined : forgeRepo(named);
      const low = match[3] ?? "";
      const high = match[4] ?? low;
      const [first, last] = [Number(low), Number(high)];
      if (
        low.length > 10 ||
        high.length > 10 ||
        repo === undefined ||
        first < 1 ||
        last < first ||
        last >= 2 ** 31 ||
        last - first >= limit
      ) {
        rowComplete = false;
        continue;
      }
      rowHasRefs = true;
      for (let n = first; n <= last; n++) {
        addPair(wanted, repo, n);
        if (!done) addPair(active, repo, n);
      }
    }
    if (!done && (!rowComplete || rowHasRefs)) incomplete = true;
  }
  return { wanted, active, incomplete };
}

export function forgeCachePath(env: PlansEnv): string {
  const abs = resolve(env.cwd, env.assetsPath);
  return join(dirname(existsSync(abs) ? realpathSync(abs) : abs), ".forge-states.json");
}

export function touchCacheLock(cache: string): void {
  try {
    mkdirSync(dirname(cache), { recursive: true });
    const mode =
      constants.O_WRONLY | constants.O_CREAT | constants.O_NOFOLLOW | constants.O_NONBLOCK;
    closeSync(openSync(`${cache}.lock`, mode, 0o666));
  } catch {
    // Matches Python's `except OSError:` fallback when the local cache directory is unwritable.
  }
}

export function githubStates(repo: string, numbers: readonly number[], env: PlansEnv): boolean {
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
      stdio: ["ignore", "pipe", "ignore"],
      encoding: "utf8",
    },
  );
  if (res.error !== undefined || !res.stdout) return false;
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
): string {
  const extra = layout === undefined ? new Map<string, number>() : extraColumns(layout);
  const cols = layout?.columns ?? new Map<string, number>();
  const observations = [...active.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .flatMap(([repo, nums]) =>
      [...nums].sort((a, b) => a - b).map((n) => [repo, n, null] as const),
    );
  const items = (layout?.rows ?? []).map((row) => {
    const threads = afterIds(cellOf(row, extra, "threads"));
    const tags = storedTags(cellOf(row, extra, "thread_harnesses"), threads);
    return {
      id: row.id,
      state: row.state,
      ref: cellOf(row, cols, "ref"),
      owner: cellOf(row, cols, "owner"),
      threads,
      thread_harnesses: Object.fromEntries(tags),
    };
  });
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
