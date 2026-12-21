import { record } from "./contracts.ts";
import { invalidRequestReply } from "./daemon-frames.ts";
import type { DaemonRuntimeServices } from "./daemon-runtime-services.ts";
import type { CachedPrEntry, CursorAdvanceInput, PrFileEntry } from "./singleflight/entry.ts";
import type { EffortCeiling, PutEtagEntryInput } from "./state-store/entry.ts";
import type { CleanLandInput, PreBriefReviewInput, WakeupEvent } from "./wakeup/entry.ts";

class InvalidParams extends Error {}

type Validator<T> = (value: unknown) => value is T;
type Shape<T> = { [K in keyof T]-?: Validator<T[K]> };

function parse<T>(value: unknown, shape: Shape<T>, path = "params"): T {
  if (!record(value)) throw new InvalidParams(path + " must be an object");
  if (Object.keys(value).some((key) => !Object.hasOwn(shape, key)))
    throw new InvalidParams(path + " contains an unknown field");
  for (const key of Object.keys(shape) as (keyof T & string)[]) {
    const field = Object.hasOwn(value, key) ? value[key] : undefined;
    if (!shape[key](field)) throw new InvalidParams("Invalid " + path + "." + key);
  }
  return value as T;
}

function optional<T>(validate: Validator<T>): Validator<T | undefined> {
  return (value): value is T | undefined => value === undefined || validate(value);
}

function oneOf<const T extends readonly string[]>(...choices: T): Validator<T[number]> {
  return (value): value is T[number] => typeof value === "string" && choices.includes(value);
}

const string: Validator<string> = (value): value is string => typeof value === "string";
const text: Validator<string> = (value): value is string =>
  string(value) && value.trim().length > 0 && value.isWellFormed() && !value.includes("\0");
const boolean: Validator<boolean> = (value): value is boolean => typeof value === "boolean";
const timestamp: Validator<number> = (value): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
const textList: Validator<string[]> = (value): value is string[] =>
  Array.isArray(value) && value.length > 0 && value.every(text);
const object: Validator<Record<string, unknown>> = record;
const payload: Validator<unknown> = (_value): _value is unknown => true;
const clock = { nowMs: optional(timestamp) };
// Optional wakeup isolation key; omitted keeps the shared default bucket.
const wakeupThread = { targetThreadId: optional(text) };
const timedKey = { key: text, ...clock };
const entryParam = { entry: object };
const ok = { ok: true };

const wakeupEvent: Shape<WakeupEvent> = {
  id: text,
  kind: oneOf("completion", "owner", "error", "blocker", "status"),
  source: text,
  summary: text,
  atMs: timestamp,
  expectedGroup: optional(text),
};
const etagEntry: Shape<PutEtagEntryInput> = {
  cacheKey: text,
  etag: text,
  body: (value): value is string => string(value) && value.isWellFormed() && !value.includes("\0"),
  fetchedAtMs: timestamp,
  updatedAtMs: timestamp,
  expiresAtMs: (value): value is number | null => value === null || timestamp(value),
};
const effortEntry: Shape<EffortCeiling> = {
  scopeKey: text,
  maxEffort: text,
  reason: text,
  source: text,
  recordedAtMs: timestamp,
  expiresAtMs: timestamp,
};
const edgeGuards = {
  mode: optional(oneOf("off", "on")),
  hasHold: optional(boolean),
  hasPause: optional(boolean),
  ambiguous: optional(boolean),
};
const preBrief: Shape<PreBriefReviewInput> = {
  ...edgeGuards,
  handbackReady: optional(boolean),
};
const positiveInt: Validator<number> = (value): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 1;
const prState = oneOf("open", "closed", "merged");
const prFileEntry: Validator<PrFileEntry> = (value): value is PrFileEntry =>
  text(value) ||
  (record(value) &&
    text(value.path) &&
    (value.previousPath === undefined || text(value.previousPath)) &&
    Object.keys(value).every((key) => key === "path" || key === "previousPath"));
const prFileList: Validator<PrFileEntry[]> = (value): value is PrFileEntry[] =>
  Array.isArray(value) && value.every(prFileEntry);
const cursorAdvance: Shape<CursorAdvanceInput> = {
  repo: text,
  number: positiveInt,
  state: prState,
  headRefOid: optional(text),
  runId: optional(text),
  attempt: optional(timestamp),
  atMs: optional(timestamp),
};
const cachedPrEntry: Shape<CachedPrEntry> = {
  repo: text,
  number: positiveInt,
  state: prState,
  headRefOid: optional(text),
  baseRefName: optional(text),
  files: prFileList,
  filesTruncated: optional(boolean),
  renamesKnown: optional(boolean),
};
const cachedPrList: Validator<CachedPrEntry[] | undefined> = (
  value,
): value is CachedPrEntry[] | undefined =>
  value === undefined ||
  (Array.isArray(value) &&
    value.every((item) => {
      try {
        parse(item, cachedPrEntry, "params.entries[]");
        return true;
      } catch {
        return false;
      }
    }));
const cleanLand: Shape<CleanLandInput> = {
  ...edgeGuards,
  verdict: optional(string),
  blockingFindings: optional(timestamp),
  followUpFindings: optional(timestamp),
  ciGreen: optional(boolean),
  ciState: optional(oneOf("green", "pending", "failing")),
  mergeQueueMode: optional(oneOf("before-enqueue", "in-queue")),
  crossFamilyVerified: optional(boolean),
  policyAuthorized: optional(boolean),
  scopeChanged: optional(boolean),
  mergeConflicts: optional(boolean),
  ref: optional(string),
  summary: optional(string),
};

function route<T>(
  shape: Shape<T>,
  execute: (services: DaemonRuntimeServices, params: T) => unknown,
) {
  return (services: DaemonRuntimeServices, params: unknown) =>
    execute(services, parse(params === undefined ? {} : params, shape));
}

const routes = {
  "daemon.services.status": route({}, (services) => services.status()),
  "daemon.wakeup.expect": route(
    { group: text, ids: textList, ...wakeupThread },
    (services, { group, ids, targetThreadId }) => {
      services.expectWakeupGroup(group, ids, targetThreadId);
      return ok;
    },
  ),
  "daemon.wakeup.cancel": route(
    { group: text, ...wakeupThread },
    (services, { group, targetThreadId }) => ({
      removed: services.cancelWakeupGroup(group, targetThreadId),
    }),
  ),
  "daemon.wakeup.record": route(
    { event: object, ...wakeupThread },
    (services, { event, targetThreadId }) => {
      const batch = services.recordWakeupEvent(
        parse(event, wakeupEvent, "params.event"),
        targetThreadId,
      );
      return { flushed: batch !== undefined, batch: batch ?? null };
    },
  ),
  "daemon.wakeup.poll": route(
    { ...clock, ...wakeupThread },
    (services, { nowMs = Date.now(), targetThreadId }) => ({
      batch: services.pollWakeups(nowMs, targetThreadId) ?? null,
    }),
  ),
  "daemon.probe.state": route(timedKey, (services, { key, nowMs = Date.now() }) =>
    services.getProbeState(key, nowMs),
  ),
  "daemon.probe.exhaust": route(timedKey, (services, { key, nowMs = Date.now() }) => {
    services.markProbeExhausted(key, nowMs);
    return ok;
  }),
  "daemon.probe.record": route(
    { ...timedKey, ok: boolean, value: payload, error: payload },
    (services, { key, ok: success, value, error, nowMs = Date.now() }) => {
      if (success) services.recordProbeSuccess(key, value, nowMs);
      else services.recordProbeFailure(key, error, nowMs);
      return ok;
    },
  ),
  "daemon.etag.get": route(
    timedKey,
    (services, { key, nowMs = Date.now() }) => services.getEtag(key, nowMs) ?? null,
  ),
  "daemon.etag.put": route(entryParam, (services, { entry }) => {
    services.putEtag(parse(entry, etagEntry, "params.entry"));
    return ok;
  }),
  "daemon.effort.get": route(
    { scopeKey: text, ...clock },
    (services, { scopeKey, nowMs = Date.now() }) =>
      services.getEffortCeiling(scopeKey, nowMs) ?? null,
  ),
  "daemon.effort.list": route(clock, (services, { nowMs = Date.now() }) =>
    services.listEffortCeilings(nowMs),
  ),
  "daemon.effort.record": route(entryParam, (services, { entry }) => {
    const ceiling = parse(entry, effortEntry, "params.entry");
    if (ceiling.expiresAtMs <= ceiling.recordedAtMs)
      throw new InvalidParams("params.entry.expiresAtMs must be after recordedAtMs");
    services.recordEffortCeiling(ceiling);
    return ok;
  }),
  "daemon.effort.clear": route({ scopeKey: text }, (services, { scopeKey }) => ({
    removed: services.clearEffortCeiling(scopeKey),
  })),
  "daemon.forge.cursor.get": route({ key: optional(text) }, (services, { key }) =>
    services.getObserverCursor(key),
  ),
  "daemon.forge.cursor.advance": route(cursorAdvance, (services, input) =>
    services.advanceObserverCursor(input),
  ),
  "daemon.forge.seed": route(
    { entries: cachedPrList, fetchedAtMs: optional(timestamp) },
    (services, { entries, fetchedAtMs }) => {
      if (entries === undefined) throw new InvalidParams("Invalid params.entries");
      return { seeded: services.seedObserverPrs(entries, fetchedAtMs) };
    },
  ),
  "daemon.forge.overlap": route(
    { repo: optional(text), entries: cachedPrList },
    (services, { repo, entries }) => services.detectPrOverlaps(repo, entries),
  ),
  "daemon.autopilot.evaluate": route(
    { edge: oneOf("pre-brief", "clean-land"), input: object },
    (services, { edge, input }): unknown => {
      if (edge === "pre-brief")
        return services.evaluatePreBriefReview(parse(input, preBrief, "params.input"));
      return services.evaluateCleanLand(parse(input, cleanLand, "params.input"));
    },
  ),
};

export function isServiceRpc(request: unknown): request is Record<string, unknown> & {
  method: keyof typeof routes;
} {
  return (
    record(request) &&
    request.jsonrpc === "2.0" &&
    typeof request.method === "string" &&
    Object.hasOwn(routes, request.method)
  );
}

function validId(id: unknown): boolean {
  return id === null || typeof id === "string" || (typeof id === "number" && Number.isFinite(id));
}

export function handleServiceRpc(
  services: DaemonRuntimeServices,
  request: unknown,
): string | undefined {
  if (!isServiceRpc(request)) return undefined;
  const notification = !Object.hasOwn(request, "id");
  if (!notification && !validId(request.id)) return invalidRequestReply;
  const header = { jsonrpc: "2.0", id: request.id };
  try {
    const result = routes[request.method](services, request.params);
    return notification ? "" : JSON.stringify({ ...header, result });
  } catch (error) {
    if (notification) return "";
    const fault =
      error instanceof InvalidParams
        ? { code: -32602, message: error.message }
        : { code: -32603, message: "Daemon service failed" };
    return JSON.stringify({ ...header, error: fault });
  }
}
