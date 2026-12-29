import assert from "node:assert/strict";
import {
  appendFileSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
  mkdirSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, afterEach } from "node:test";

import { pythonRegex } from "../parity/regex.ts";
import { classifySender, project, projectT3, quoteSnippet, render, writePrivate } from "./entry.ts";
import type { OwnerEntry, RecordValue } from "./entry.ts";
import type { Quality } from "./projector.ts";

const roots: string[] = [];
afterEach(() => {
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
});
function root(): string {
  const dir = mkdtempSync(join(tmpdir(), "owner-stream-test-"));
  roots.push(dir);
  return dir;
}
function jsonl(path: string, records: RecordValue[]): void {
  writeFileSync(path, records.map((r) => JSON.stringify(r)).join("\n") + "\n");
}
function owner(ts: number, text: string): OwnerEntry {
  return { ts, text, sender: "owner", anchor: "Question?", anchorResolved: true };
}

void test("standing file mtime and message age never drop owner messages", () => {
  const dir = root();
  const file = join(dir, "standing");
  const now = 1_000_000_000;
  writeFileSync(file, "literal standing\n");
  utimesSync(file, (now - 10_000) / 1000, (now - 10_000) / 1000);
  const entries = [
    owner(now - 7 * 24 * 3_600_000, "week old order"),
    owner(now - 3 * 3_600_000, "three hour order"),
  ];
  const result = render({
    entries: Object.assign(entries, { quality: verifiedQuality() }),
    standingFiles: [file],
    handoff: "",
    nowMs: now,
    stateRoot: dir,
    key: "test",
  });
  assert.equal(result.truncated, false);
  assert.match(result.text, pythonRegex("completeness: complete\\n"));
  assert.match(result.text, pythonRegex("week old order(?:.|\\n)*three hour order"));
  assert.match(result.text, pythonRegex("literal standing\\n"));
});

void test("inline truncation downgrades a complete stream to partial", () => {
  const dir = root();
  const entries = [owner(1, "old " + "a".repeat(18000)), owner(2, "newest")];
  const result = render({
    entries: Object.assign(entries, { quality: verifiedQuality() }),
    standingFiles: [],
    handoff: "",
    nowMs: 3,
    stateRoot: dir,
    key: "test",
  });
  assert.equal(result.truncated, true);
  assert.match(result.text, pythonRegex("completeness: partial\\n"));
  assert.match(result.text, pythonRegex("WARNING: INCOMPLETE_OWNER_STREAM"));
  assert.doesNotMatch(result.text, pythonRegex("completeness: complete"));
});

void test("T3 feed is complete only for a contiguous non-empty range from zero", () => {
  const feed = (positions: number[]) => ({
    thread: { threadId: "synthetic-thread" },
    hasMore: false,
    items: positions.map((position) => ({
      type: "user_message",
      createdBy: "user",
      creationSource: "web",
      text: "Synthetic order",
      position,
    })),
  });
  for (const positions of [[], [0, 1, 3], [0, 1, 1], [1, 2]]) {
    const result = projectT3(feed(positions));
    assert.equal(result.entries.quality.completeness, "incomplete", JSON.stringify(positions));
    assert.equal(result.lastPosition, undefined, JSON.stringify(positions));
  }
  const result = projectT3(feed([2, 0, 1]));
  assert.equal(result.entries.quality.completeness, "complete");
  assert.equal(result.entries.quality.authorship, "verified");
  assert.equal(result.lastPosition, 2);
});

void test("missing standing files retain all entries with an actionable advisory", () => {
  const dir = root();
  for (const standingFiles of [[], [join(dir, "absent")]]) {
    const result = render({
      entries: [owner(1, "old message")],
      standingFiles,
      handoff: "",
      nowMs: 100_000_000,
      stateRoot: dir,
      key: "test",
    });
    assert.match(result.text, pythonRegex("old message"));
    assert.match(result.text, pythonRegex("advisory:"));
    assert.match(result.text, pythonRegex("action:"));
  }
});

void test("overflow preserves the entire package privately and prioritizes recent complete messages", () => {
  const dir = root();
  const file = join(dir, "standing");
  writeFileSync(file, "standing literal");
  const now = 100_000_000;
  utimesSync(file, 1, 1);
  const entries = [owner(now - 100, "old " + "a".repeat(18000)), owner(now - 10, "newest")];
  const result = render({
    entries,
    standingFiles: [file],
    handoff: "full handoff",
    nowMs: now,
    stateRoot: dir,
    key: "test",
  });
  assert.equal(result.truncated, true);
  assert.match(result.text, pythonRegex("TRUNCATED_INLINE"));
  assert.match(result.text, pythonRegex("newest"));
  assert.match(result.text, pythonRegex("advisory:"));
  assert.match(result.text, pythonRegex("action:"));
  const path = result.handoffPath ?? "";
  const saved = readFileSync(path, "utf8");
  assert.match(saved, pythonRegex("standing literal"));
  assert.match(saved, pythonRegex("full handoff"));
  assert.ok(saved.includes(entries[0]?.text ?? "missing"));
  assert.match(saved, pythonRegex("newest"));
  assert.equal(statSync(path).mode & 0o777, 0o600);
});

void test("private writes reject repositories and use mode 0600", () => {
  const dir = root();
  const repo = join(dir, "repo");
  mkdirSync(repo);
  mkdirSync(join(repo, ".git"));
  assert.throws(() => writePrivate(join(repo, "state", "file"), "private"), pythonRegex("action:"));
  const file = join(dir, "private");
  writePrivate(file, "synthetic");
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.equal(readFileSync(file, "utf8"), "synthetic");
});

void test("retains untimestamped entries alongside a standing file", () => {
  const dir = root();
  const file = join(dir, "standing");
  writeFileSync(file, "synthetic");
  const entry = { ...owner(1, "retained"), untimestamped: true };
  const result = render({
    entries: [entry],
    standingFiles: [file],
    handoff: "",
    nowMs: Date.now(),
    stateRoot: dir,
    key: "sample",
  });
  assert.match(result.text, pythonRegex("retained"));
});

function verifiedQuality(): Quality {
  const counts = { unknown: 0, skipped: 0, corrupt: 0, truncated: 0, warnings: [] };
  return { ...counts, completeness: "complete", authorship: "verified" };
}

function claude(role: string, content: unknown, timestamp = 1, sessionId = "session"): RecordValue {
  return { type: role, timestamp, sessionId, message: { role, content } };
}

function packet(dir: string, result: ReturnType<typeof project>): string {
  return render({
    entries: result.entries,
    standingFiles: [],
    handoff: "",
    nowMs: 42,
    stateRoot: dir,
    key: "test",
  }).text;
}

void test("structured T3 retains all four intents, quoted context and direct answers", () => {
  const intents = ["turn_start", "steer", "queued_turn", "promoted_queued_to_steer"];
  const rows = [
    ...intents.map((inputIntent, i) => ({
      type: "user_message",
      createdBy: "user",
      creationSource: i % 2 ? "web" : "mobile",
      inputIntent,
      text: `Synthetic order ${i}`,
      context: [{ type: "quote", text: "Prior question?" }],
    })),
    ...["mcp", "server", "provider"].map((creationSource) => ({
      type: "user_message",
      createdBy: "agent",
      creationSource,
      text: "Synthetic peer",
    })),
    {
      type: "user_message",
      createdBy: "user",
      creationSource: "web",
      senderThreadId: "other",
      text: "Peer",
    },
    {
      type: "user_message",
      createdBy: "user",
      creationSource: "web",
      scheduledTaskId: "timer",
      text: "Timer",
    },
    {
      type: "user_input_request",
      status: "completed",
      answeredBy: null,
      questionAnswer: { answers: { choose: "Blue" }, questionTextById: { choose: "Which color?" } },
    },
    {
      type: "user_input_request",
      status: "completed",
      answeredBy: { threadId: "other" },
      questionAnswer: { answers: { choose: "Green" } },
    },
  ];
  const feed = {
    thread: { threadId: "synthetic-thread" },
    hasMore: false,
    items: rows
      .map((row, position) => ({
        ...row,
        position,
        itemId: `fixture-${position}`,
        updatedAt: "2026-01-01T00:00:00Z",
      }))
      .reverse(),
  };
  const result = projectT3(feed);
  const text = packet(root(), result);
  assert.match(text, pythonRegex("completeness: complete\\nauthorship: verified"));
  assert.match(text, pythonRegex("unknown: 0\\nskipped: 0\\ncorrupt: 0\\ntruncated: 0"));
  assert.deepEqual(result.entries.map((entry) => entry.inputIntent).slice(0, 4), intents);
  assert.equal(result.entries.length, 5);
  assert.ok(result.entries.every((entry) => entry.sender === "owner"));
  assert.match(text, pythonRegex("Prior question\\?"));
  assert.match(text, pythonRegex("Which color\\?.*|Blue"));
  assert.doesNotMatch(text, pythonRegex("Green|Synthetic peer|Timer"));
  assert.match(
    packet(root(), projectT3({ ...feed, hasMore: true })),
    pythonRegex("WARNING: INCOMPLETE_OWNER_STREAM"),
  );
  const flagged = projectT3({
    ...feed,
    items: [
      ...feed.items,
      {
        type: "user_input_request",
        position: 42,
        text: "Unattributed answer",
      },
      {
        type: "user_message",
        position: 43,
        creationSource: "web",
        text: "No author",
        textTruncated: true,
      },
      {
        type: "user_message",
        position: 44,
        createdBy: "user",
        creationSource: "mobile",
        text: "owner",
      },
      { type: "future_event", position: 45 },
      null,
    ],
  });
  assert.deepEqual(
    flagged.entries.slice(-3).map((entry) => entry.sender),
    ["unknown", "unverified_owner", "owner"],
  );
  assert.match(
    packet(root(), flagged),
    pythonRegex(
      "completeness: incomplete\\nauthorship: unverified\\nunknown: 1\\nskipped: 1\\ncorrupt: 1\\ntruncated: 1",
    ),
  );
});

void test("Claude retains supported user formats and quarantines unknown wrappers", () => {
  const dir = root();
  const file = join(dir, "claude.jsonl");
  const queued = (prompt: string, extra = {}) => ({
    type: "attachment",
    sessionId: "session",
    attachment: { type: "queued_command", commandMode: "prompt", prompt, ...extra },
  });
  jsonl(file, [
    claude("assistant", [
      { type: "text", text: "Use the **blue** option?" },
      { type: "tool_use", name: "AskUserQuestion", input: { question: "Continue the test?" } },
    ]),
    queued("Queue a synthetic order"),
    queued("[Response: Use the blue option?; ref=fixture] quoted order"),
    queued("[assistant-quote-1]\n> Continue the test?\n\nFollow the order"),
    queued("Synthetic origin", { origin: { kind: "system", producer: "test" } }),
    claude("user", "<system-reminder>synthetic metadata</system-reminder>\n/cmd arg"),
    claude("user", [{ type: "image", source: { type: "base64", data: "AA==" } }]),
    { ...claude("user", "Synthetic sidechain"), isSidechain: true },
    claude("user", '<teammate-message teammate_id="synthetic">Synthetic peer</teammate-message>'),
    claude("user", "<cross-session-message>Synthetic cross-session</cross-session-message>"),
    claude("user", "[T3 Code: Synthetic agent]"),
    claude("user", "<future-tag>Synthetic quarantine</future-tag>"),
  ]);
  appendFileSync(file, "{CANARY_SECRET\n" + JSON.stringify(claude("user", "EOF command", 2)));
  const result = project([file]);
  assert.deepEqual(
    result.entries.map((entry) => entry.sender),
    [
      "unverified_owner",
      "unverified_owner",
      "unverified_owner",
      "unverified_owner",
      "unverified_owner",
      "unknown",
      "unverified_owner",
    ],
  );
  assert.ok(result.entries.slice(0, 3).every((entry) => entry.anchorResolved));
  assert.equal(result.entries[3]?.text, "/cmd arg");
  assert.equal(result.entries[4]?.text, "[image-only]");
  assert.equal(result.entries.at(-1)?.text, "EOF command");
  assert.equal(result.entries.quality.warnings.length, 1);
  const diagnostic = result.entries.quality.warnings[0] ?? "";
  assert.deepEqual(Object.keys(JSON.parse(diagnostic) as RecordValue), [
    "path",
    "line",
    "offset",
    "code",
  ]);
  const text = packet(dir, result);
  assert.match(
    text,
    pythonRegex(
      "completeness: incomplete\\nauthorship: unverified\\nunknown: 1\\nskipped: 0\\ncorrupt: 1\\ntruncated: 0",
    ),
  );
  assert.match(text, pythonRegex("# Unknown authorship quarantine.*Synthetic quarantine", "s"));
  assert.doesNotMatch(
    text + diagnostic,
    pythonRegex("CANARY_SECRET|all owner messages are retained"),
  );
  assert.equal(quoteSnippet("[assistant-quote-abc]\n> example text\n> more"), "example text\nmore");
  assert.equal(classifySender({ message: { content: "Unknown envelope" } }), "unknown");
});

void test("Codex record shapes keep only heuristic user candidates", () => {
  const dir = root();
  const file = join(dir, "codex.jsonl");
  const message = (role: string, text: string) => ({
    timestamp: "2026-01-01T00:00:00Z",
    type: "response_item",
    payload: { type: "message", role, content: [{ type: "input_text", text }] },
  });
  jsonl(file, [
    message("developer", "Synthetic developer"),
    message("assistant", "Synthetic question?"),
    message("user", "[T3 Code: synthetic injection]"),
    message("user", "Example reply"),
  ]);
  const result = project([file]);
  assert.deepEqual(
    result.entries.map(({ sender, text, anchor }) => [sender, text, anchor]),
    [["unverified_owner", "Example reply", "Synthetic question?"]],
  );
  assert.match(packet(dir, result), pythonRegex("completeness: partial\\nauthorship: heuristic"));
});

void test("Antigravity requires full transcript and reports truncated fields", () => {
  const dir = root();
  const full = join(dir, "transcript_full.jsonl");
  const truncated = join(dir, "transcript.jsonl");
  const user = {
    type: "USER_INPUT",
    source: "USER_EXPLICIT",
    step_index: 0,
    created_at: "2026-01-01T00:00:00Z",
    status: "DONE",
    content: "Synthetic request",
  };
  jsonl(full, [user, { ...user, content: "[T3 Code: synthetic peer]" }]);
  jsonl(truncated, [{ ...user, truncated_fields: ["content"] }]);
  const trusted = project([full]);
  assert.deepEqual(
    trusted.entries.map((entry) => entry.sender),
    ["unverified_owner"],
  );
  assert.match(packet(dir, trusted), pythonRegex("completeness: partial\\nauthorship: heuristic"));
  const rejected = project([truncated]);
  assert.equal(rejected.entries.length, 0);
  assert.ok(packet(dir, rejected).includes(`action: Use ${full}.`));
  assert.match(packet(dir, rejected), pythonRegex("completeness: incomplete"));
  appendFileSync(full, JSON.stringify({ ...user, truncated_fields: ["content"] }));
  const partial = project([full], trusted);
  assert.equal(partial.entries.quality.truncated, 1);
  assert.equal(partial.entries.length, 1);
});

void test("isolates anchors by both transcript path and session id", () => {
  const dir = root();
  const a = join(dir, "a.jsonl");
  const b = join(dir, "b.jsonl");
  jsonl(a, [
    claude("assistant", "Question A?", 1),
    claude("assistant", "Question C?", 2, "other-session"),
    claude("user", "Yes", 4),
    claude("user", "[Response: Question B?] No", 5),
  ]);
  jsonl(b, [claude("assistant", "Question B?", 3)]);
  const result = project([b, a]);
  assert.deepEqual(
    result.entries.map((entry) => entry.anchor),
    ["Question A?", "UNRESOLVED_QUOTE Question B?"],
  );
});

void test("streams 150,000 rows and retains a final JSON record without a newline", () => {
  const dir = root();
  const file = join(dir, "large.jsonl");
  const row = JSON.stringify(claude("user", "Synthetic command"));
  writeFileSync(
    file,
    `${row}\n`.repeat(149_999) + JSON.stringify(claude("user", "Final synthetic command")),
  );
  const result = project([file]);
  assert.equal(result.entries.length, 150_000);
  assert.equal(result.entries.at(-1)?.text, "Final synthetic command");
  appendFileSync(file, "\n" + row);
  const appended = project([file], result);
  assert.equal(appended.entries.length, 150_001);
  assert.equal(appended.entries.quality.corrupt, 0);
});

void test("rebuilds after a partially written final record is completed", () => {
  const file = join(root(), "appending.jsonl");
  const row = JSON.stringify(claude("user", "Synthetic"));
  writeFileSync(file, row.slice(0, -3));
  const partial = project([file]);
  assert.equal(partial.entries.quality.corrupt, 1);
  appendFileSync(file, row.slice(-3));
  const complete = project([file], partial);
  assert.equal(complete.entries.quality.corrupt, 0);
  assert.equal(complete.entries[0]?.text, "Synthetic");
});
