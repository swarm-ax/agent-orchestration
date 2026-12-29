import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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

  const bytes = evaluateContextBudget({ bytesSinceRefresh: DEFAULT_FALLBACK_BYTES });
  assert.equal(bytes.action, "refresh");
  assert.equal(bytes.reason, "fallback_bytes");

  const keep = evaluateContextBudget({
    turnsSinceRefresh: DEFAULT_FALLBACK_TURNS - 1,
    bytesSinceRefresh: DEFAULT_FALLBACK_BYTES - 1,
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
    "bytesSinceRefresh",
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
  assert.equal(metrics.callsSinceRefresh, undefined);

  assert.equal(readClaudeTranscriptMetrics(join(dir, "missing.jsonl")), undefined);
  const empty = writeJsonl(dir, "empty.jsonl", []);
  writeFileSync(empty, "", "utf8");
  assert.equal(readCodexTranscriptMetrics(empty), undefined);
});

void test("F1: truncated tail omits callsSinceRefresh so policy cannot stall in hysteresis_wait", () => {
  const dir = makeTempDir();
  const pad = "x".repeat(28_000);
  const lines: string[] = [];
  for (let i = 0; i < 12; i += 1) {
    lines.push(
      JSON.stringify({
        type: "assistant",
        requestId: `req-${i}`,
        message: { model: "claude-test-1", usage: { input_tokens: 360_000 } },
        pad,
      }),
    );
  }
  const file = writeJsonl(dir, "claude-large.jsonl", lines);
  const metrics = readClaudeTranscriptMetrics(file);
  assert.ok(metrics !== undefined);
  assert.equal(metrics.contextTokens, 360_000);
  assert.equal(metrics.callsSinceRefresh, undefined);
  const decision = evaluateContextBudget({
    provider: "claude",
    contextTokens: metrics.contextTokens,
    contextWindow: 1_000_000,
    callsSinceRefresh: metrics.callsSinceRefresh,
    atBoundary: true,
  });
  assert.equal(decision.action, "refresh");
  assert.equal(decision.reason, "threshold_reached");
});

void test("F2a: deduplicates Claude assistant rows sharing requestId or message.id", () => {
  const dir = makeTempDir();
  const lines: string[] = [];
  for (let i = 0; i < 9; i += 1) {
    for (let block = 0; block < 3; block += 1) {
      lines.push(
        JSON.stringify({
          type: "assistant",
          ...(i % 2 === 0 ? { requestId: `req-${i}` } : {}),
          message: {
            id: `msg-${i}`,
            model: "claude-test-1",
            usage: { input_tokens: 180_000 },
          },
        }),
      );
    }
  }
  const file = writeJsonl(dir, "claude-dedup.jsonl", lines);
  const metrics = readClaudeTranscriptMetrics(file);
  assert.ok(metrics !== undefined);
  assert.equal(metrics.callsSinceRefresh, 9);
  const decision = evaluateContextBudget({
    provider: "claude",
    contextTokens: metrics.contextTokens,
    callsSinceRefresh: metrics.callsSinceRefresh,
  });
  assert.equal(decision.action, "keep");
  assert.equal(decision.reason, "hysteresis_wait");
});

void test("F2b: counts only one Codex usage shape when both are present", () => {
  const dir = makeTempDir();
  const lines: string[] = [];
  for (let i = 0; i < 5; i += 1) {
    lines.push(
      JSON.stringify({
        type: "token_usage_record",
        payload: { usage: { input_tokens: 180_000, cached_input_tokens: 100_000 } },
      }),
      JSON.stringify({
        type: "event_msg",
        payload: {
          type: "token_count",
          info: { last_token_usage: { input_tokens: 180_000, cached_input_tokens: 100_000 } },
        },
      }),
    );
  }
  const file = writeJsonl(dir, "codex-both.jsonl", lines);
  const metrics = readCodexTranscriptMetrics(file);
  assert.ok(metrics !== undefined);
  assert.equal(metrics.callsSinceRefresh, 5);
  const decision = evaluateContextBudget({
    provider: "codex",
    contextTokens: metrics.contextTokens,
    callsSinceRefresh: metrics.callsSinceRefresh,
  });
  assert.equal(decision.action, "keep");
  assert.equal(decision.reason, "hysteresis_wait");
});

void test("F3: ignores Claude synthetic and sidechain rows", () => {
  const dir = makeTempDir();
  const file = writeJsonl(dir, "claude-filter.jsonl", [
    JSON.stringify({
      type: "assistant",
      requestId: "req-main",
      message: { model: "claude-test-1", usage: { input_tokens: 360_000 } },
    }),
    JSON.stringify({
      type: "assistant",
      requestId: "req-synth",
      message: { model: "<synthetic>", usage: { input_tokens: 0 } },
    }),
    JSON.stringify({
      type: "assistant",
      isSidechain: true,
      requestId: "req-side",
      message: { model: "claude-test-1", usage: { input_tokens: 9_000 } },
    }),
  ]);
  const metrics = readClaudeTranscriptMetrics(file);
  assert.ok(metrics !== undefined);
  assert.equal(metrics.contextTokens, 360_000);
  assert.equal(metrics.callsSinceRefresh, 1);
});

void test("F4: returns transcriptBytes when tail contains no parseable token sample", () => {
  const dir = makeTempDir();
  const hugeLine = JSON.stringify({ type: "user", pad: "z".repeat(70_000) });
  const file = writeJsonl(dir, "no-sample.jsonl", [hugeLine]);
  const metrics = readClaudeTranscriptMetrics(file);
  assert.ok(metrics !== undefined);
  assert.equal(metrics.contextTokens, undefined);
  assert.ok((metrics.transcriptBytes ?? 0) > 65_536);
  const decision = evaluateContextBudget({
    provider: "claude",
    contextTokens: metrics.contextTokens,
    bytesSinceRefresh: DEFAULT_FALLBACK_BYTES,
  });
  assert.equal(decision.action, "refresh");
  assert.equal(decision.reason, "fallback_bytes");
  assert.ok(decision.actionLine.startsWith("action: "));
  assert.ok(metrics.warning?.includes("action: ") === true);
});

void test("preserves refreshCap: null opt-out and always emits actionLine", () => {
  assert.equal(computeRefreshThreshold(1_000_000, { refreshCap: null }), null);
  const disabled = evaluateContextBudget({
    provider: "claude",
    contextTokens: 500_000,
    callsSinceRefresh: 50,
    config: { refreshCap: null },
  });
  assert.equal(disabled.action, "keep");
  assert.equal(disabled.reason, "token_threshold_disabled");
  assert.equal(disabled.threshold, null);
  assert.ok(disabled.actionLine.startsWith("action: "));

  const warned = evaluateContextBudget({
    provider: "claude",
    contextTokens: 500_000,
    harnessWarning: true,
    config: { refreshCap: null },
  });
  assert.equal(warned.action, "refresh");
  assert.equal(warned.reason, "harness_warning");
  assert.ok(warned.actionLine.startsWith("action: "));

  const below = evaluateContextBudget({ provider: "codex", contextTokens: 1_000 });
  assert.ok(below.actionLine.startsWith("action: "));
  const wait = evaluateContextBudget({
    provider: "claude",
    contextTokens: 200_000,
    callsSinceRefresh: 1,
  });
  assert.ok(wait.actionLine.startsWith("action: "));
  const none = evaluateContextBudget({});
  assert.ok(none.actionLine.startsWith("action: "));
});

void test("F5: treats claudeAgent, claude_code, and custom cacheWriteProviders as cache_write", () => {
  assert.equal(cacheProfileForProvider("claudeAgent"), "cache_write");
  assert.equal(cacheProfileForProvider("claude_code"), "cache_write");
  assert.equal(computeMinCalls("claudeAgent"), DEFAULT_MIN_CALLS_CACHE_WRITE);
  assert.equal(computeMinCalls("claude_code"), DEFAULT_MIN_CALLS_CACHE_WRITE);
  const custom = evaluateContextBudget({
    provider: "vendor-x",
    contextTokens: 200_000,
    callsSinceRefresh: 15,
    config: { cacheWriteProviders: ["vendor-x"] },
  });
  assert.equal(custom.cacheProfile, "cache_write");
  assert.equal(custom.minCalls, 25);
  assert.equal(custom.action, "keep");
  assert.equal(custom.reason, "hysteresis_wait");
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

const claudeCall = (id: string, inputTokens = 20_000, pad = "") =>
  JSON.stringify({
    type: "assistant",
    requestId: id,
    message: { usage: { input_tokens: inputTokens } },
    pad,
  });
const compactBoundary = '{"type":"system","subtype":"compact_boundary"}';

void test("audit: harness warnings take precedence over both the token threshold and hysteresis", () => {
  for (const contextTokens of [90_000, 150_000]) {
    const result = evaluateContextBudget({
      provider: "claude",
      contextTokens,
      callsSinceRefresh: 1,
      harnessWarning: true,
    });
    assert.equal(result.reason, "harness_warning");
    assert.equal(result.action, "refresh");
  }
});

void test("audit: resets call counts and IDs at the last compact boundary", () => {
  const previous = Array.from({ length: 40 }, (_, index) => claudeCall(String(index)));
  const file = writeJsonl(makeTempDir(), "compact.jsonl", [
    compactBoundary,
    ...previous,
    compactBoundary,
    claudeCall("0"),
  ]);
  assert.equal(readClaudeTranscriptMetrics(file)?.callsSinceRefresh, 1);
});

void test("audit: counts only the post-compaction calls in a transcript larger than 64 KiB", () => {
  const file = writeJsonl(makeTempDir(), "compact-large.jsonl", [
    claudeCall("old", 190_000, "x".repeat(100_000)),
    compactBoundary,
    claudeCall("new", 20_000),
  ]);
  assert.equal(readClaudeTranscriptMetrics(file)?.callsSinceRefresh, 1);
});

void test("audit: recovers a token sample behind a line larger than 64 KiB", () => {
  const userLine = JSON.stringify({ type: "user", text: "é".repeat(35_000) });
  const recent = [claudeCall("new", 20_000), userLine];
  const file = writeJsonl(makeTempDir(), "long-tail.jsonl", [
    claudeCall("old", 190_000, "x".repeat(800_000)),
    compactBoundary,
    ...recent,
  ]);
  const before = readFileSync(file);
  const metrics = readClaudeTranscriptMetrics(file);
  assert.ok(metrics !== undefined);
  assert.equal(metrics.contextTokens, 20_000);
  assert.equal(metrics.bytesSinceRefresh, Buffer.byteLength(recent.join("\n") + "\n"));
  assert.deepEqual(readFileSync(file), before);
  assert.equal(metrics.callsSinceRefresh, 1);
  assert.equal(evaluateContextBudget({ ...metrics }).reason, "below_threshold");
});

void test("audit: historical file size alone cannot trigger the byte fallback", () => {
  const file = writeJsonl(makeTempDir(), "large-history.jsonl", [
    JSON.stringify({ type: "user", text: "x".repeat(DEFAULT_FALLBACK_BYTES) }),
    compactBoundary,
    '{"type":"user"}',
  ]);
  const metrics = readClaudeTranscriptMetrics(file);
  assert.ok(metrics !== undefined);
  assert.ok((metrics.transcriptBytes ?? 0) >= DEFAULT_FALLBACK_BYTES);
  assert.equal(metrics.callsSinceRefresh, 0);
  assert.equal(metrics.contextTokens, undefined);
  assert.equal(evaluateContextBudget({ ...metrics }).reason, "no_telemetry_below_fallback");
  const input = { transcriptBytes: 1_000_000, bytesSinceRefresh: DEFAULT_FALLBACK_BYTES };
  assert.equal(evaluateContextBudget(input).reason, "fallback_bytes");
});

void test("audit: renamed Claude and Anthropic instances retain cache-write hysteresis", () => {
  for (const provider of ["claudeAgent_workspace_fixture", "claude_team", "AnthropicEnterprise"]) {
    assert.equal(computeMinCalls(provider), 25);
    assert.equal(computeMinCalls(provider, { cacheWriteProviders: [] }), 10);
  }
  assert.equal(
    computeMinCalls("claudeAgent_workspace_fixture", { cacheWriteProviders: ["claude"] }),
    10,
  );
});

void test("audit: missing-sample diagnostics put the action at the start of a line", () => {
  const file = writeJsonl(makeTempDir(), "no-usage.jsonl", ['{"type":"user"}']);
  const warning = readClaudeTranscriptMetrics(file)?.warning;
  assert.equal(
    warning?.split("\n").some((line) => line.startsWith("action: ")),
    true,
  );
});

void test("audit: accepts native Codex and explicit refresh records as epoch boundaries", () => {
  const old = '{"type":"token_usage_record","payload":{"usage":{"input_tokens":190000}}}';
  const fresh = '{"type":"token_usage_record","payload":{"usage":{"input_tokens":20000}}}';
  const file = writeJsonl(makeTempDir(), "codex.jsonl", [
    old,
    '{"type":"event_msg","payload":{"type":"context_compacted"}}',
    old,
    '{"type":"refresh"}',
    fresh,
  ]);
  const metrics = readCodexTranscriptMetrics(file);
  assert.ok(metrics !== undefined);
  assert.equal(metrics.callsSinceRefresh, 1);
  assert.equal(metrics.bytesSinceRefresh, Buffer.byteLength(fresh) + 1);
  assert.equal(metrics.contextTokens, 20_000);
});
