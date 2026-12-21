import type { BurstShaper, Priority } from "./burst-shaper.ts";
import type { EtagCache } from "./etag-cache.ts";
import type { ForgeClient } from "./forge-client.ts";
import { isRecord } from "./forge-graphql.ts";
import type { PrFileEntry } from "./overlap.ts";
import type { Singleflight } from "./singleflight.ts";

export type ObserveMode = "board" | "land-check";
export type ObservedState = "open" | "closed" | "merged";

export type ObserveTarget = {
  readonly repo: string;
  readonly number: number;
  readonly runId?: string;
  readonly attempt?: number;
};

export type ObservedItem = {
  readonly repo: string;
  readonly number: number;
  readonly kind?: "issue" | "pull_request";
  readonly state: ObservedState;
  readonly headRefOid?: string;
  readonly baseRefName?: string;
  readonly runId?: string;
  readonly attempt?: number;
  readonly files?: readonly PrFileEntry[];
  readonly stale: boolean;
  readonly fetchedAtMs: number;
};

export type ObserverEnvelope = {
  readonly cursor: number;
  readonly key: string;
  readonly repo: string;
  readonly number: number;
  readonly state: ObservedState;
  readonly previousState: ObservedState | undefined;
  readonly headRefOid: string | undefined;
  readonly runId: string | undefined;
  readonly attempt: number | undefined;
  readonly atMs: number;
  readonly requiresResponse: false;
  readonly requestsWork: false;
};

export type CursorAdvanceInput = {
  readonly repo: string;
  readonly number: number;
  readonly state: ObservedState;
  readonly headRefOid?: string;
  readonly runId?: string;
  readonly attempt?: number;
  readonly atMs?: number;
};

export type ObserverCursorResult = {
  readonly changed: boolean;
  readonly cursor: number;
  readonly envelope: ObserverEnvelope | null;
};

export type ObserverTelemetry = {
  readonly requests: number;
  readonly cacheHits: number;
  readonly staleServed: number;
  readonly revalidated304: number;
  readonly rateLimitWaitMs: number;
  readonly emittedEnvelopes: number;
  readonly dedupedPolls: number;
  readonly cursor: number;
};

export type ObserveOptions = {
  readonly mode?: ObserveMode;
  readonly priority?: Priority;
  readonly busy?: boolean;
};

export type ObserveResult = {
  readonly items: readonly ObservedItem[];
  readonly envelopes: readonly ObserverEnvelope[];
  readonly cursor: number;
  readonly telemetry: ObserverTelemetry;
};

export type BatchObserverOptions = {
  readonly client: ForgeClient;
  readonly maxBatchSize?: number;
  readonly maxConcurrency?: number;
  readonly freshTtlMs?: number;
  readonly staleTtlMs?: number;
  readonly nowMs?: () => number;
  readonly singleflight?: Singleflight<unknown>;
  readonly etagCache?: EtagCache;
  readonly shaper?: BurstShaper<() => void>;
};

const alphanumeric = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";

function validName(value: string, allowed: string, maxLength: number): boolean {
  if (value.length === 0 || value.length > maxLength) return false;
  for (const char of value) {
    if (!allowed.includes(char)) return false;
  }
  return true;
}

export function splitRepo(full: string): [string, string] {
  const parts = full.split("/");
  if (parts.length !== 2) throw new RangeError("Invalid repository identifier");
  const [owner, repo] = parts;
  if (
    owner === undefined ||
    repo === undefined ||
    !validName(owner, alphanumeric + "-", 39) ||
    owner.startsWith("-") ||
    owner.endsWith("-") ||
    owner.includes("--") ||
    !validName(repo, alphanumeric + "_.-", 100) ||
    repo === "." ||
    repo === ".."
  ) {
    throw new RangeError("Invalid repository identifier");
  }
  return [owner, repo];
}

export function formatObserverCursorKey(parts: {
  readonly repo: string;
  readonly head?: string | undefined;
  readonly run?: string | undefined;
  readonly attempt?: number | undefined;
}): string {
  const head = parts.head ?? "-";
  const run = parts.run ?? "-";
  const attempt = parts.attempt === undefined ? "-" : String(parts.attempt);
  return `${parts.repo}/${head}/${run}/${attempt}`;
}

export function buildBatchedRepoQuery(
  owner: string,
  repo: string,
  numbers: readonly number[],
): string {
  splitRepo(`${owner}/${repo}`);
  if (numbers.length === 0) throw new RangeError("Batch query requires at least one number");
  const fields: string[] = [];
  for (const num of numbers) {
    if (!Number.isInteger(num) || num < 1 || num > 2_147_483_647) {
      throw new RangeError("Invalid issue or pull request number");
    }
    fields.push(
      `r${num}: issueOrPullRequest(number: ${num}) { ... on Issue { issueState: state } ... on PullRequest { pullState: state headRefOid baseRefName files(first: 100) { nodes { path } } } }`,
    );
  }
  return `query BatchObserve { repository(owner: "${owner}", name: "${repo}") { ${fields.join(" ")} } }`;
}

function parseState(value: unknown): ObservedState | undefined {
  if (value === "OPEN" || value === "open") return "open";
  if (value === "CLOSED" || value === "closed") return "closed";
  if (value === "MERGED" || value === "merged") return "merged";
  return undefined;
}

function parseFiles(node: Record<string, unknown>): string[] | undefined {
  const files = isRecord(node.files) ? node.files.nodes : undefined;
  if (!Array.isArray(files)) return undefined;
  const out: string[] = [];
  for (const item of files) {
    if (isRecord(item) && typeof item.path === "string" && item.path.trim() !== "") {
      out.push(item.path);
    }
  }
  return out;
}

export function parseBatchNodes(
  repo: string,
  numbers: readonly number[],
  data: unknown,
  nowMs: number,
  meta: ReadonlyMap<number, ObserveTarget>,
): ObservedItem[] {
  const repository = isRecord(data) && isRecord(data.repository) ? data.repository : undefined;
  if (repository === undefined) return [];
  const items: ObservedItem[] = [];
  for (const num of numbers) {
    const node = repository[`r${num}`];
    if (!isRecord(node)) continue;
    const isPr = node.pullState !== undefined;
    const state = parseState(isPr ? node.pullState : node.issueState);
    if (state === undefined) continue;
    const target = meta.get(num);
    const files = isPr ? parseFiles(node) : undefined;
    const headRefOid = typeof node.headRefOid === "string" ? node.headRefOid : undefined;
    const baseRefName = typeof node.baseRefName === "string" ? node.baseRefName : undefined;
    items.push({
      repo,
      number: num,
      kind: isPr ? "pull_request" : "issue",
      state,
      ...(headRefOid === undefined ? {} : { headRefOid }),
      ...(baseRefName === undefined ? {} : { baseRefName }),
      ...(target?.runId === undefined ? {} : { runId: target.runId }),
      ...(target?.attempt === undefined ? {} : { attempt: target.attempt }),
      ...(files === undefined ? {} : { files }),
      stale: false,
      fetchedAtMs: nowMs,
    });
  }
  return items;
}
