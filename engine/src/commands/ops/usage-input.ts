import { lstatSync } from "node:fs";

import { shellQuote } from "../../commands-dispatch/pycompat.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { truthy } from "../retro/ledger.ts";
import { runKey } from "../shared/run-id.ts";
import { fromCwd, textOf } from "./files.ts";
import { finish } from "./result.ts";
import {
  codexTurns,
  deferNow,
  map,
  metric,
  parseJson,
  rowsOf,
  stampOf,
  type Obj,
  type Observation,
} from "./usage-codex.ts";
import { readPlain } from "./usage-store.ts";

const TERMINAL = new Set(["completed", "failed", "interrupted", "cancelled", "rolled_back"]);
const T3_FIELDS = [
  ["input_tokens", "inputTokens"],
  ["output_tokens", "outputTokens"],
  ["cached_input_tokens", "cachedInputTokens"],
  ["cache_write_input_tokens", "cacheWriteInputTokens"],
  ["duration_ms", "durationMs"],
  ["context_input_tokens", "contextInputTokens"],
  ["context_cached_input_tokens", "contextCachedInputTokens"],
] as const;
function sourceBytes(cwd: string, input: string, limit: number, onOversize?: () => void): Buffer {
  const path = fromCwd(cwd, input);
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (stat?.isFile() !== true) deferNow("a source file needs Python");
  if (stat.size <= limit)
    return readPlain(path, stat.size) ?? deferNow("a source file disappeared");
  onOversize?.();
  return finish(1, [
    "action: use a smaller source file or adjust preferences.ledger.usage_source_bytes",
  ]);
}

function legacyImport(bytes: Buffer, input: string): never {
  const text = textOf(bytes, bytes.length) ?? deferNow("ledger import input is not UTF-8");
  const first = map(
    parseJson(
      text.split("\n").find((line) => !pythonRegex(String.raw`^[\t\v\f\r ]*\Z`).test(line)) ?? "",
    ),
  );
  if (
    !Object.hasOwn(first, "event") ||
    !(Object.hasOwn(first, "ts") || Object.hasOwn(first, "run_key"))
  )
    return deferNow("split ledger import needs Python");
  return finish(1, [
    `action: old-layout ledger imports are unsupported; inspect the source with orch.py history --ledger ${shellQuote(input)}`,
  ]);
}

function t3Observation(thread: unknown, run: Obj): Observation {
  const usage = map(run.usage);
  const metrics = Object.fromEntries(T3_FIELDS.map(([key, name]) => [key, metric(usage[name])]));
  if (metrics.duration_ms === undefined) {
    const [start, end] = [stampOf(run.startedAt), stampOf(run.completedAt)];
    if (start !== undefined && end !== undefined)
      metrics.duration_ms = metric(
        end.ms - start.ms + Math.floor((end.micros - start.micros) / 1000),
      );
  }
  return {
    run: runKey(run.runId),
    thread: [run.threadId, thread].find(truthy),
    ended: run.completedAt,
    started: run.startedAt,
    metrics,
    model: run.executedModel,
    window: metric(usage.contextWindow, 1),
    requested: run.model,
    tier: [run.effectiveServiceTier, usage.serviceTier, run.serviceTier].find(truthy),
    provider: run.providerInstanceId,
    driver: [run.providerDriverKind, run.driverKind].find(truthy),
  };
}

function t3Runs(bytes: Buffer): { thread: unknown; run: Obj }[] {
  const decoded = textOf(bytes, bytes.length) ?? deferNow("T3 export is not UTF-8");
  const text = decoded.startsWith("\uFEFF") ? decoded.slice(1) : decoded;
  // JSON.parse can read deeper containers than Python.
  let depth = 0;
  for (const [token] of text.matchAll(
    pythonRegex(String.raw`"(?:[^"\\]|\\.)*"|[{}\x5b\x5d]`, "gs"),
  )) {
    if (token === "{" || token === "[") {
      if (++depth >= 900) deferNow("T3 export nesting needs Python");
    } else if (token === "}" || token === "]") depth--;
  }
  const root = map(parseJson(text) ?? deferNow("T3 export needs Python"));
  const payload = map(Object.hasOwn(root, "structuredContent") ? root.structuredContent : root);
  if (!Array.isArray(payload.threads) && !Array.isArray(payload.recentRuns))
    deferNow("T3 export needs Python");
  const threads: unknown[] = Array.isArray(payload.threads) ? payload.threads : [];
  return [payload, ...threads.map(map)].flatMap((node) => {
    const thread = [node.threadId, map(node.thread).threadId].find(truthy);
    return Array.isArray(node.recentRuns)
      ? node.recentRuns.map((run: unknown) => ({ thread, run: map(run) }))
      : [];
  });
}

export function t3Observations(
  cwd: string,
  input: string,
  limit: number,
  onOversize: () => void,
): Observation[] {
  const bytes = sourceBytes(cwd, input, limit, onOversize);
  return t3Runs(bytes)
    .filter(({ run }) => typeof run.status === "string" && TERMINAL.has(run.status))
    .map(({ thread, run }) => t3Observation(thread, run));
}

export function singleObservation(
  cwd: string,
  source: "codex" | "t3" | "manual",
  input: string | undefined,
  limit: number,
  id: string,
  splitImport: boolean,
): Observation {
  if (source === "manual") {
    if (input !== undefined) deferNow("the input does not match the single-run source");
    return { run: id, metrics: {} };
  }
  if (input === undefined) {
    if (source === "codex") deferNow("the input does not match the single-run source");
    finish(1, ["action: pass --input for codex or t3; use manual for estimates or unknown fields"]);
  }
  const bytes = sourceBytes(cwd, input, limit);
  if (splitImport) legacyImport(bytes, input);
  if (source === "t3") {
    const matches = t3Runs(bytes).filter(({ run }) => run.runId === id);
    const match = matches[0];
    if (!match || matches.length !== 1)
      return finish(1, [
        "action: pass a T3 thread read with exactly one matching recentRuns entry",
      ]);
    const { thread, run } = match;
    if (typeof run.status === "object" && run.status !== null) deferNow("T3 export needs Python");
    if (typeof run.status !== "string" || !TERMINAL.has(run.status))
      return finish(1, ["action: capture usage after the T3 run reaches a terminal state"]);
    return t3Observation(thread, run);
  }
  const turn = codexTurns(rowsOf(bytes)).find((seen) => seen.run === id);
  return turn ?? deferNow("Codex rollout lacks the requested terminal turn");
}
