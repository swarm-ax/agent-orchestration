import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, test } from "node:test";

import {
  DEFAULT_FALLBACK_BYTES,
  DEFAULT_FALLBACK_TURNS,
  DEFAULT_MIN_CALLS_CACHE_WRITE,
  DEFAULT_MIN_CALLS_IMPLICIT_CACHE,
  DEFAULT_REFRESH_CAP,
  cacheProfileForProvider,
  computeMinCalls,
  computeRefreshThreshold,
  evaluateContextBudget,
  readAntigravityTranscriptMetrics,
  readClaudeTranscriptMetrics,
  readCodexTranscriptMetrics,
  readEnvContextMetrics,
} from "./entry.ts";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "ao-context-budget-"));
  tempDirs.push(dir);
  return dir;
}

function writeJsonl(dir: string, name: string, lines: string[]): string {
  const filePath = join(dir, name);
  writeFileSync(filePath, lines.join("\n") + "\n", "utf8");
  return filePath;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
});

void test("computes refresh thresholds for known, unknown, and custom windows", () => {
  assert.equal(computeRefreshThreshold(1_000_000), 150_000);
  assert.equal(computeRefreshThreshold(200_000), 100_000);
  assert.equal(computeRefreshThreshold(undefined), DEFAULT_REFRESH_CAP);
  assert.equal(computeRefreshThreshold(0), DEFAULT_REFRESH_CAP);
  assert.equal(computeRefreshThreshold(-5), DEFAULT_REFRESH_CAP);
  assert.equal(computeRefreshThreshold(250_000, { refreshCap: 120_000 }), 120_000);
  assert.equal(
    computeRefreshThreshold(200_000, { refreshCap: 150_000, windowFraction: 0.4 }),
    80_000,
  );
});

void test("classifies cache profiles and minimum call hysteresis", () => {
  assert.equal(cacheProfileForProvider("claude"), "cache_write");
  assert.equal(cacheProfileForProvider("Anthropic"), "cache_write");
  assert.equal(cacheProfileForProvider("codex"), "implicit_cache");
  assert.equal(cacheProfileForProvider("gemini"), "implicit_cache");
  assert.equal(cacheProfileForProvider("antigravity"), "implicit_cache");
  assert.equal(cacheProfileForProvider(undefined), "implicit_cache");

  assert.equal(computeMinCalls("claude"), DEFAULT_MIN_CALLS_CACHE_WRITE);
  assert.equal(computeMinCalls("codex"), DEFAULT_MIN_CALLS_IMPLICIT_CACHE);
  assert.equal(computeMinCalls("antigravity"), DEFAULT_MIN_CALLS_IMPLICIT_CACHE);
});

void test("enforces hysteresis and boundary gating with telemetry", () => {
  const claudeWait = evaluateContextBudget({
    provider: "claude",
    contextTokens: 160_000,
    contextWindow: 1_000_000,
    callsSinceRefresh: 24,
    atBoundary: true,
  });
  assert.equal(claudeWait.action, "keep");
  assert.equal(claudeWait.reason, "hysteresis_wait");
  assert.equal(claudeWait.minCalls, 25);

  const claudeRefresh = evaluateContextBudget({
    provider: "claude",
    contextTokens: 160_000,
    contextWindow: 1_000_000,
    callsSinceRefresh: 25,
    atBoundary: true,
  });
  assert.equal(claudeRefresh.action, "refresh");
  assert.equal(claudeRefresh.reason, "threshold_reached");

  const codexRefresh = evaluateContextBudget({
    provider: "codex",
    contextTokens: 160_000,
    contextWindow: 400_000,
    callsSinceRefresh: 10,
    atBoundary: true,
  });
  assert.equal(codexRefresh.action, "refresh");
  assert.equal(codexRefresh.reason, "threshold_reached");

  const midTurn = evaluateContextBudget({
    provider: "antigravity",
    contextTokens: 200_000,
    contextWindow: 1_000_000,
    callsSinceRefresh: 30,
    atBoundary: false,
  });
  assert.equal(midTurn.action, "keep");
  assert.equal(midTurn.reason, "not_at_boundary");

  const below = evaluateContextBudget({
    provider: "claude",
    contextTokens: 99_999,
    contextWindow: 200_000,
    callsSinceRefresh: 40,
  });
  assert.equal(below.action, "keep");
  assert.equal(below.reason, "below_threshold");
  assert.equal(below.threshold, 100_000);
});

void test("falls back deterministically without telemetry", () => {
  const warn = evaluateContextBudget({ harnessWarning: true });
  assert.equal(warn.action, "refresh");
  assert.equal(warn.reason, "harness_warning");
  assert.equal(warn.telemetry, false);

  const turns = evaluateContextBudget({ turnsSinceRefresh: DEFAULT_FALLBACK_TURNS });
  assert.equal(turns.action, "refresh");
  assert.equal(turns.reason, "fallback_turns");

  const bytes = evaluateContextBudget({ transcriptBytes: DEFAULT_FALLBACK_BYTES });
  assert.equal(bytes.action, "refresh");
  assert.equal(bytes.reason, "fallback_bytes");

  const keep = evaluateContextBudget({
    turnsSinceRefresh: DEFAULT_FALLBACK_TURNS - 1,
    transcriptBytes: DEFAULT_FALLBACK_BYTES - 1,
  });
  assert.equal(keep.action, "keep");
  assert.equal(keep.reason, "no_telemetry_below_fallback");

  const blocked = evaluateContextBudget({
    harnessWarning: true,
    turnsSinceRefresh: 99,
    atBoundary: false,
  });
  assert.equal(blocked.action, "keep");
  assert.equal(blocked.reason, "not_at_boundary");
});

void test("reads Claude JSONL summing input, cache creation, and cache read tokens", () => {
  const dir = makeTempDir();
  const file = writeJsonl(dir, "claude.jsonl", [
    JSON.stringify({
      type: "assistant",
      timestamp: "2026-12-29T10:00:00Z",
      message: {
        model: "claude-test-1",
        usage: {
          input_tokens: 100,
          cache_creation_input_tokens: 200,
          cache_read_input_tokens: 300,
        },
      },
    }),
    "{broken",
    JSON.stringify({
      type: "assistant",
      timestamp: "2026-12-29T10:01:00Z",
      message: {
        model: "claude-test-1",
        usage: { input_tokens: 10, cache_creation_input_tokens: 20, cache_read_input_tokens: 70 },
      },
    }),
  ]);

  const metrics = readClaudeTranscriptMetrics(file);
  assert.ok(metrics !== undefined);
  assert.equal(metrics.provider, "claude");
  assert.equal(metrics.source, "transcript");
  assert.equal(metrics.contextTokens, 100);
  assert.equal(metrics.model, "claude-test-1");
  assert.equal(metrics.callsSinceRefresh, 2);
  assert.equal(metrics.observedAt, "2026-12-29T10:01:00Z");
  assert.deepEqual(Object.keys(metrics).sort(), [
    "callsSinceRefresh",
    "contextTokens",
    "model",
    "observedAt",
    "provider",
    "source",
    "transcriptBytes",
  ]);
});

void test("reads both Codex shapes without double-counting cached_input_tokens", () => {
  const dir = makeTempDir();
  const usageRecordFile = writeJsonl(dir, "codex-record.jsonl", [
    JSON.stringify({
      type: "token_usage_record",
      timestamp: "2026-12-29T10:00:00Z",
      payload: {
        model: "codex-test-1",
        usage: { input_tokens: 1200, cached_input_tokens: 1000, output_tokens: 50 },
      },
    }),
  ]);
  const recordMetrics = readCodexTranscriptMetrics(usageRecordFile);
  assert.ok(recordMetrics !== undefined);
  assert.equal(recordMetrics.contextTokens, 1200);
  assert.equal(recordMetrics.model, "codex-test-1");

  const tokenCountFile = writeJsonl(dir, "codex-event.jsonl", [
    JSON.stringify({
      type: "event_msg",
      timestamp: "2026-12-29T10:02:00Z",
      payload: {
        type: "token_count",
        info: {
          model_context_window: 200_000,
          last_token_usage: { input_tokens: 5400, cached_input_tokens: 5000, output_tokens: 80 },
        },
      },
    }),
  ]);
  const eventMetrics = readCodexTranscriptMetrics(tokenCountFile);
  assert.ok(eventMetrics !== undefined);
  assert.equal(eventMetrics.contextTokens, 5400);
  assert.equal(eventMetrics.contextWindow, 200_000);
  assert.equal(eventMetrics.callsSinceRefresh, 1);
});

void test("reads Antigravity JSONL summing input_tokens and cache_read_tokens", () => {
  const dir = makeTempDir();
  const file = writeJsonl(dir, "antigravity.jsonl", [
    JSON.stringify({
      type: "PLANNER_RESPONSE",
      timestamp: "2026-12-29T10:05:00Z",
      model: "gemini-test-1",
      input_tokens: 250,
      cache_read_tokens: 1750,
    }),
  ]);
  const metrics = readAntigravityTranscriptMetrics(file);
  assert.ok(metrics !== undefined);
  assert.equal(metrics.provider, "antigravity");
  assert.equal(metrics.contextTokens, 2000);
  assert.equal(metrics.model, "gemini-test-1");
  assert.equal(metrics.callsSinceRefresh, 1);
});

void test("drops truncated first line in bounded tail read and handles missing/empty files", () => {
  const dir = makeTempDir();
  const pad = "x".repeat(200);
  const file = writeJsonl(dir, "tail.jsonl", [
    JSON.stringify({
      type: "PLANNER_RESPONSE",
      input_tokens: 9999,
      cache_read_tokens: 0,
      pad,
    }),
    JSON.stringify({
      type: "PLANNER_RESPONSE",
      input_tokens: 40,
      cache_read_tokens: 60,
    }),
  ]);

  const metrics = readAntigravityTranscriptMetrics(file, { tailBytes: 120 });
  assert.ok(metrics !== undefined);
  assert.equal(metrics.contextTokens, 100);
  assert.equal(metrics.callsSinceRefresh, 1);

  assert.equal(readClaudeTranscriptMetrics(join(dir, "missing.jsonl")), undefined);
  const empty = writeJsonl(dir, "empty.jsonl", []);
  writeFileSync(empty, "", "utf8");
  assert.equal(readCodexTranscriptMetrics(empty), undefined);
});

void test("reads generic env metrics and ignores invalid values", () => {
  const valid = readEnvContextMetrics({
    AO_CONTEXT_TOKENS: "42000",
    AO_CONTEXT_WINDOW: "200000",
    AO_CONTEXT_MODEL: "generic-1",
  });
  assert.deepEqual(valid, {
    provider: "env",
    source: "env",
    contextTokens: 42_000,
    contextWindow: 200_000,
    model: "generic-1",
  });

  assert.equal(readEnvContextMetrics({}), undefined);
  assert.equal(readEnvContextMetrics({ AO_CONTEXT_TOKENS: "-10" }), undefined);
  assert.equal(readEnvContextMetrics({ AO_CONTEXT_TOKENS: "12.5" }), undefined);
  assert.equal(readEnvContextMetrics({ AO_CONTEXT_TOKENS: "abc" }), undefined);
  assert.deepEqual(readEnvContextMetrics({ AO_CONTEXT_TOKENS: "100", AO_CONTEXT_WINDOW: "0" }), {
    provider: "env",
    source: "env",
    contextTokens: 100,
  });
});
