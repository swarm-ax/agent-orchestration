import type { BurstShaper, Priority } from "./burst-shaper.ts";
import type { EtagCache } from "./etag-cache.ts";
import type { ForgeClient } from "./forge-client.ts";
import {
  createReadOnlyGraphqlQuery,
  isRecord,
  type ReadOnlyGraphqlQuery,
} from "./forge-graphql.ts";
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
  readonly filesTruncated?: boolean;
  readonly renamesKnown?: boolean;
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
  readonly number?: number | undefined;
  readonly head?: string | undefined;
  readonly run?: string | undefined;
  readonly attempt?: number | undefined;
}): string {
  return JSON.stringify([
    parts.repo,
    parts.number ?? null,
    parts.head ?? null,
    parts.run ?? null,
    parts.attempt ?? null,
  ]);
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
      `r${num}: issueOrPullRequest(number: ${num}) { ... on Issue { issueState: state } ... on PullRequest { pullState: state headRefOid baseRefName files(first: 100) { pageInfo { hasNextPage } nodes { path } } } }`,
    );
  }
  return `query BatchObserve { repository(owner: "${owner}", name: "${repo}") { ${fields.join(" ")} } }`;
}

export function buildBatchGraphqlDocument(
  owner: string,
  repo: string,
  numbers: readonly number[],
): ReadOnlyGraphqlQuery {
  return createReadOnlyGraphqlQuery(buildBatchedRepoQuery(owner, repo, numbers));
}

function parseState(value: unknown): ObservedState | undefined {
  if (value === "OPEN" || value === "open") return "open";
  if (value === "CLOSED" || value === "closed") return "closed";
  if (value === "MERGED" || value === "merged") return "merged";
  return undefined;
}

function parseFiles(node: Record<string, unknown>): {
  files: string[] | undefined;
  filesTruncated: boolean;
} {
  const container = isRecord(node.files) ? node.files : undefined;
  const pageInfo = isRecord(container?.pageInfo) ? container.pageInfo : undefined;
  const filesTruncated = pageInfo?.hasNextPage === true;
  const nodes = container?.nodes;
  if (!Array.isArray(nodes)) return { files: undefined, filesTruncated };
  const out: string[] = [];
  for (const item of nodes) {
    if (isRecord(item) && typeof item.path === "string" && item.path.trim() !== "") {
      out.push(item.path);
    }
  }
  return { files: out, filesTruncated };
}

function parseBatchNode(
  repo: string,
  num: number,
  node: Record<string, unknown>,
  nowMs: number,
  target: ObserveTarget | undefined,
): ObservedItem {
  const isPr = node.pullState !== undefined;
  const state = parseState(isPr ? node.pullState : node.issueState);
  if (state === undefined) {
    throw new Error(`Invalid forge GraphQL batch response for ${repo}: invalid node r${num}`);
  }
  const parsedFiles = isPr ? parseFiles(node) : { files: undefined, filesTruncated: false };
  const headRefOid = typeof node.headRefOid === "string" ? node.headRefOid : undefined;
  const baseRefName = typeof node.baseRefName === "string" ? node.baseRefName : undefined;
  return {
    repo,
    number: num,
    kind: isPr ? "pull_request" : "issue",
    state,
    ...(headRefOid === undefined ? {} : { headRefOid }),
    ...(baseRefName === undefined ? {} : { baseRefName }),
    ...(target?.runId === undefined ? {} : { runId: target.runId }),
    ...(target?.attempt === undefined ? {} : { attempt: target.attempt }),
    ...(parsedFiles.files === undefined ? {} : { files: parsedFiles.files }),
    ...(parsedFiles.filesTruncated ? { filesTruncated: true } : {}),
    ...(isPr ? { renamesKnown: false } : {}),
    stale: false,
    fetchedAtMs: nowMs,
  };
}

export function parseBatchNodes(
  repo: string,
  numbers: readonly number[],
  data: unknown,
  nowMs: number,
  meta: ReadonlyMap<number, ObserveTarget>,
): ObservedItem[] {
  const repository = isRecord(data) && isRecord(data.repository) ? data.repository : undefined;
  if (repository === undefined) {
    throw new Error(`Invalid forge GraphQL batch response for ${repo}: missing repository`);
  }
  const items: ObservedItem[] = [];
  for (const num of numbers) {
    const alias = `r${num}`;
    if (!Object.hasOwn(repository, alias)) {
      throw new Error(`Invalid forge GraphQL batch response for ${repo}: missing alias ${alias}`);
    }
    const node = repository[alias];
    if (node === null) continue;
    if (!isRecord(node)) {
      throw new Error(`Invalid forge GraphQL batch response for ${repo}: malformed alias ${alias}`);
    }
    items.push(parseBatchNode(repo, num, node, nowMs, meta.get(num)));
  }
  return items;
}
