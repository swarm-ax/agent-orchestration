import { pythonRegex } from "../parity/regex.ts";
import { issueFields } from "./config.ts";
import { validSignature } from "./distinct.ts";
import { forgeRepo, UnsupportedBacklog, type Row } from "./identity.ts";
import { mapping, sourceJson, strictUtf8 } from "./source-json.ts";
import { ageMicros, backlogMicros } from "./timestamp.ts";

const number = pythonRegex(String.raw`^[1-9][0-9]{0,9}\Z`);
const compactOffset = pythonRegex(String.raw`(T.*[+-][0-9]{2})([0-9]{2})?\Z`);
const tokenPattern = String.raw`"(?:[^"\\]|\\.)*"|[{}\[\]:,]`;
type Key = [repo: string, number: number];
type ForgeState = {
  repo: string;
  number: number;
  state: "open" | "closed" | "merged";
  fresh: boolean;
  opened: number | null;
  priorityFields: Row;
};
type ForgeCache = {
  states: ForgeState[];
  activeSignatures: Map<string, Key>;
  closedSignatures: Map<string, [closedMicros: number, Key]>;
};

function decode(bytes: Uint8Array | undefined): string {
  if (bytes === undefined) return "";
  let text: string;
  try {
    text = strictUtf8(bytes);
  } catch {
    return "";
  }
  return text;
}

// JS enumerates numeric property names in numeric order. The cache's first matching
// signature belongs to the first open issue in the source mapping.
function issueOrder(text: string): Map<string, Set<string>> {
  const order = new Map<string, Set<string>>();
  let depth = 0,
    previous = "",
    keys: Set<string> | undefined;
  const tokens = pythonRegex(tokenPattern, "g");
  for (let match = tokens.exec(text); match !== null; match = tokens.exec(text)) {
    const token = match[0];
    if (token === "{" || token === "[") depth++;
    else if (token === "}" || token === "]") depth--;
    else if ((previous === "{" || previous === ",") && token.startsWith('"')) {
      const name: unknown = JSON.parse(token);
      if (typeof name !== "string") continue;
      if (depth === 1) {
        keys = new Set<string>();
        order.set(name, keys);
      } else if (depth === 2) keys?.add(name);
    }
    previous = token;
  }
  return order;
}

function newer(past: [number, Key], at: number, [repo, n]: Key): boolean {
  return (
    at > past[0] ||
    (at === past[0] && (repo > past[1][0] || (repo === past[1][0] && n > past[1][1])))
  );
}

function indexSignatures(
  cache: ForgeCache,
  entry: Row,
  { repo, number: n, state }: ForgeState,
  now: number,
): void {
  const signatures: unknown = entry.signatures;
  if (!Array.isArray(signatures)) return;
  if (state === "closed") {
    const unverified = entry.signature_unverified;
    if (unverified === true) return;
    if (unverified !== undefined && unverified !== null && unverified !== false)
      throw new UnsupportedBacklog("nonboolean forge signature verification flag");
  }
  const key: Key = [repo, n];
  const candidates: readonly unknown[] = signatures;
  for (const signature of candidates) {
    if (!validSignature(signature)) continue;
    if (state === "open") {
      if (!cache.activeSignatures.has(signature)) cache.activeSignatures.set(signature, key);
      continue;
    }
    const at = backlogMicros(entry.closed_at, true);
    if (at === null || ageMicros(now, at) < 0) continue;
    const previous = cache.closedSignatures.get(signature);
    if (previous === undefined || newer(previous, at, key))
      cache.closedSignatures.set(signature, [at, key]);
  }
}

function openedAt(raw: unknown): number | null {
  const stamp =
    typeof raw === "string"
      ? raw.replace(
          compactOffset,
          (_, head: string, minutes: string | undefined) => `${head}:${minutes ?? "00"}`,
        )
      : raw;
  return backlogMicros(stamp, true);
}

function observe(
  repo: string,
  rawNumber: string,
  entry: Row,
  now: number,
  ttl: number,
): ForgeState | null {
  const state = entry.state;
  if ((state !== "open" && state !== "closed" && state !== "merged") || !number.test(rawNumber))
    return null;
  const stamp = backlogMicros(entry.ts, true);
  const age = stamp === null ? null : ageMicros(now, stamp);
  if (state === "open" && (age === null || age < 0)) return null;
  const created = state === "open" ? openedAt(entry.created_at) : null;
  return {
    repo,
    number: Number(rawNumber),
    state,
    fresh: age !== null && age >= 0 && age / 1e6 < ttl,
    opened: created !== null && ageMicros(now, created) >= 0 ? created : null,
    priorityFields: mapping(entry.priority_fields) ?? {},
  };
}

export function decodeForgeCache(
  bytes: Uint8Array | undefined,
  now: number,
  ttl: number,
): ForgeCache {
  const cache: ForgeCache = {
    states: [],
    activeSignatures: new Map(),
    closedSignatures: new Map(),
  };
  const text = decode(bytes),
    raw = sourceJson(text);
  if (raw === null) return cache;
  const order = issueOrder(text);
  const seen = new Set<string>();
  for (const name of Object.keys(raw).sort()) {
    const repo = forgeRepo(name),
      entries = mapping(raw[name]);
    if (repo === null || entries === null) continue;
    for (const rawNumber of order.get(name) ?? []) {
      const entry = mapping(entries[rawNumber]);
      if (entry === null) continue;
      const observation = observe(repo, rawNumber, entry, now, ttl);
      if (observation === null) continue;
      const key = repo + "#" + rawNumber;
      if (seen.has(key)) throw new UnsupportedBacklog("repeated normalized forge observation");
      seen.add(key);
      cache.states.push(observation);
      indexSignatures(cache, entry, observation, now);
    }
  }
  return cache;
}

type GithubStateEntry = {
  state: "open" | "closed" | "merged";
  priority_fields?: Record<string, string>;
  created_at?: string;
};

const GITHUB_STATES = new Set(["OPEN", "CLOSED", "MERGED"]);

/** Extract known states and supported priority fields from GraphQL nodes, matching Python's `_github_states`. */
export function extractGithubStates(
  nodes: Readonly<Record<string, unknown>>,
  numbers: readonly number[],
): Record<number, GithubStateEntry> {
  const result: Record<number, GithubStateEntry> = {};
  for (const n of numbers) {
    const node = mapping(nodes[`r${String(n)}`]);
    if (node === null) continue;
    const pullState = node.pullState;
    const rawState =
      typeof pullState === "string" && pullState !== "" ? pullState : node.issueState;
    if (typeof rawState !== "string" || !GITHUB_STATES.has(rawState)) continue;
    const entry: GithubStateEntry = {
      state: rawState.toLowerCase() as GithubStateEntry["state"],
    };
    if (typeof node.body === "string")
      entry.priority_fields = Object.fromEntries(issueFields(node.body));
    if (typeof node.createdAt === "string") entry.created_at = node.createdAt;
    result[n] = entry;
  }
  return result;
}
