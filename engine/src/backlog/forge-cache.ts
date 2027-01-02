import {
  isDict,
  isList,
  PyFloat,
  PyInt,
  pyJsonLoadsLenient,
  type PyJson,
  type PyObject,
} from "../commands/landing/forge/py-json.ts";
import { Defer } from "../commands/review/report-text.ts";
import { pythonRegex } from "../parity/regex.ts";
import { issueFields } from "./config.ts";
import { validSignature } from "./distinct.ts";
import { forgeRepo, UnsupportedBacklog, type Row } from "./identity.ts";
import { mapping, strictUtf8 } from "./source-json.ts";
import { ageMicros, backlogMicros } from "./timestamp.ts";

const number = pythonRegex(String.raw`^[1-9][0-9]{0,9}\Z`);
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
  try {
    return strictUtf8(bytes);
  } catch {
    return "";
  }
}

function newer(past: [number, Key], at: number, [repo, n]: Key): boolean {
  return (
    at > past[0] ||
    (at === past[0] && (repo > past[1][0] || (repo === past[1][0] && n > past[1][1])))
  );
}

function isPyTruthy(value: PyJson | undefined): boolean {
  if (value instanceof PyFloat) return value.value !== 0;
  if (value instanceof PyInt) return value.value !== 0n;
  if (isList(value)) return value.length > 0;
  if (isDict(value)) return value.size > 0;
  return value !== undefined && value !== null && value !== false && value !== 0 && value !== "";
}

function toPlainValue(value: PyJson | undefined): unknown {
  if (value instanceof PyFloat) return value.value;
  if (value instanceof PyInt) return value.value;
  if (isList(value)) return value.map((item) => toPlainValue(item));
  if (isDict(value)) return toPlainObject(value);
  return value;
}

function toPlainObject(obj: PyObject): Row {
  const out: Record<string, unknown> = {};
  obj.forEach((value, key) => {
    out[key] = toPlainValue(value);
  });
  return out;
}

function parseCacheDict(text: string): PyObject | null {
  try {
    const parsed = pyJsonLoadsLenient(text);
    return isDict(parsed) ? parsed : null;
  } catch (error) {
    if (error instanceof Defer || error instanceof Error) return null;
    throw error;
  }
}

const BASIC_ISO = pythonRegex(
  String.raw`^([0-9]{4})([0-9]{2})([0-9]{2})([T ])([0-9]{2})([0-9]{2})?([0-9]{2})?(.*)\Z`,
);
const SHORT_TIME = pythonRegex(
  String.raw`^([0-9]{4}-[0-9]{2}-[0-9]{2}[T ][0-9]{2})(?::([0-9]{2}))?([Z+-].*)\Z`,
);
const COMPACT_OFFSET = pythonRegex(String.raw`(T.*[+-][0-9]{2})([0-9]{2})?\Z`);

export function normalizeForgeIso(value: string): string {
  const extended = value.replace(
    BASIC_ISO,
    (_, y, m, d, sep, hh, mm, ss, rest) =>
      `${y}-${m}-${d}${sep}${hh}:${mm ?? "00"}:${ss ?? "00"}${rest}`,
  );
  const expanded = extended.replace(
    SHORT_TIME,
    (_, head, mm, rest) => `${head}:${mm ?? "00"}:00${rest}`,
  );
  return expanded.replace(
    COMPACT_OFFSET,
    (_, head: string, minutes) => `${head}:${minutes ?? "00"}`,
  );
}

function cacheMicros(raw: PyJson | undefined): number | null {
  try {
    return backlogMicros(typeof raw === "string" ? normalizeForgeIso(raw) : raw, true);
  } catch (error) {
    if (error instanceof UnsupportedBacklog) return null;
    throw error;
  }
}

function indexSignatures(
  cache: ForgeCache,
  entry: PyObject,
  { repo, number: n, state }: ForgeState,
  now: number,
): void {
  const signatures = entry.get("signatures");
  if (!isList(signatures)) return;
  if (state === "closed" && isPyTruthy(entry.get("signature_unverified"))) return;
  const key: Key = [repo, n];
  for (const signature of signatures) {
    if (!validSignature(signature)) continue;
    if (state === "open") {
      if (!cache.activeSignatures.has(signature)) cache.activeSignatures.set(signature, key);
      continue;
    }
    const at = cacheMicros(entry.get("closed_at"));
    if (at === null || ageMicros(now, at) < 0) continue;
    const previous = cache.closedSignatures.get(signature);
    if (previous === undefined || newer(previous, at, key))
      cache.closedSignatures.set(signature, [at, key]);
  }
}

function observe(
  repo: string,
  rawNumber: string,
  entry: PyObject,
  now: number,
  ttl: number,
): ForgeState | null {
  const state = entry.get("state");
  if ((state !== "open" && state !== "closed" && state !== "merged") || !number.test(rawNumber))
    return null;
  const stamp = cacheMicros(entry.get("ts"));
  const age = stamp === null ? null : ageMicros(now, stamp);
  if (state === "open" && (age === null || age < 0)) return null;
  const created = state === "open" ? cacheMicros(entry.get("created_at")) : null;
  const priority = entry.get("priority_fields");
  return {
    repo,
    number: Number(rawNumber),
    state,
    fresh: age !== null && age >= 0 && age / 1e6 < ttl,
    opened: created !== null && ageMicros(now, created) >= 0 ? created : null,
    priorityFields: isDict(priority) ? toPlainObject(priority) : {},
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
  const raw = parseCacheDict(decode(bytes));
  if (raw === null) return cache;
  const seen = new Map<string, number>();
  for (const name of [...raw.keys()].sort()) {
    const repo = forgeRepo(name),
      entries = raw.get(name);
    if (repo === null || !isDict(entries)) continue;
    entries.forEach((value, rawNumber) => {
      if (!isDict(value)) return;
      const observation = observe(repo, rawNumber, value, now, ttl);
      if (observation === null) return;
      const key = repo + "#" + rawNumber;
      const prior = seen.get(key);
      if (prior !== undefined) {
        const previous = cache.states[prior];
        cache.states[prior] =
          observation.state === "open" || previous === undefined
            ? observation
            : {
                repo: observation.repo,
                number: observation.number,
                state: observation.state,
                fresh: observation.fresh,
                opened: previous.opened,
                priorityFields: observation.priorityFields,
              };
      } else {
        seen.set(key, cache.states.length);
        cache.states.push(observation);
      }
      indexSignatures(cache, value, observation, now);
    });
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
