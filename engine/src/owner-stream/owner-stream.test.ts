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
import { classifySender, project, quoteSnippet, render, writePrivate } from "./entry.ts";
import type { OwnerEntry, RecordValue } from "./entry.ts";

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
function msg(role: string, ts: number, content: unknown): RecordValue {
  return { timestamp: ts, message: { role, content } };
}
function owner(ts: number, text: string): OwnerEntry {
  return { ts, text, sender: "owner", anchor: "Question?", anchorResolved: true };
}

void test("classifies transcript and structured sources without authorizing unknown wrappers", () => {
  const classify = (content: unknown, extra: RecordValue = {}) =>
    classifySender({ ...extra, message: { content } });
  for (const text of ["hello", "[Response: short; ref=x] trailing", "[assistant-quote-1]\n> short"])
    assert.equal(classify(text), "owner");
  for (const text of ["[T3 Code: peer sent this message, not the user]", 'Delegated task "x"'])
    assert.equal(classify(text), "peer_agent");
  for (const text of ["[T3 Code: scheduled timer]", "[T3 Code: cron]"])
    assert.equal(classify(text), "scheduled");
  for (const text of [
    "",
    "<task-notification>x",
    "<system-reminder>x",
    "<local-command-x>",
    "<command-name>x",
    "<command-message>x",
  ])
    assert.equal(classify(text), "harness_system");
  assert.equal(classify("hello", { isMeta: true }), "harness_system");
  assert.equal(classify("hello", { isCompactSummary: true }), "harness_system");
  assert.equal(classify([{ type: "tool_result", content: "x" }]), "harness_system");
  assert.equal(classify("[other] x"), "unknown");
  assert.equal(
    classify("x", { senderThreadId: "peer", createdBy: "user", creationSource: "web" }),
    "peer_agent",
  );
  for (const source of ["schedule", "cron", "watch"])
    assert.equal(classify("x", { creationSource: source }), "scheduled");
  assert.equal(classify("x", { creationSource: "system" }), "harness_system");
  assert.equal(classify("x", { createdBy: "user", creationSource: "web" }), "owner");
  assert.equal(classify("x", { createdBy: "user", creationSource: "alien" }), "unknown");
});

void test("resolves normalized cross-session quote to most recent earlier tail with trailing header text", () => {
  const dir = root();
  const a = join(dir, "a.jsonl");
  const b = join(dir, "b.jsonl");
  const prefix = "Synthetic **opening** with `markup`";
  jsonl(a, [
    msg("assistant", 1, `${prefix} ${"filler ".repeat(100)} Old question?`),
    msg("assistant", 3, `${prefix} ${"filler ".repeat(100)} Final question?`),
    msg("assistant", 5, `${prefix} Future question?`),
  ]);
  jsonl(b, [
    msg("user", 4, "[Response: Synthetic opening with markup; ref=opaque] trailing text\nYes"),
  ]);
  const result = project([b, a]);
  assert.equal(result.entries.length, 1);
  const entry = result.entries[0];
  assert.ok(entry);
  assert.equal(entry.anchorResolved, true);
  assert.match(entry.anchor, pythonRegex("Final question\\?"));
  assert.doesNotMatch(entry.anchor, pythonRegex("Old question|Future question"));
});

void test("unresolved quotes preserve the literal snippet", () => {
  const dir = root();
  const file = join(dir, "session");
  jsonl(file, [
    msg("assistant", 1, "unrelated"),
    msg("user", 2, "[Response: absent words; ref=opaque] yes"),
  ]);
  const entry = project([file]).entries[0];
  assert.ok(entry);
  assert.equal(entry.anchorResolved, false);
  assert.match(entry.anchor, pythonRegex("UNRESOLVED_QUOTE absent words"));
  assert.equal(quoteSnippet("[assistant-quote-abc]\n> example text\n> more"), "example text\nmore");
});

void test("anchors long replies to preceding interactive tool question", () => {
  const dir = root();
  const file = join(dir, "session");
  jsonl(file, [
    msg("assistant", 1, [
      { type: "text", text: "Please choose." },
      { type: "tool_use", name: "AskUserQuestion", input: { question: "Which synthetic option?" } },
    ]),
    msg("user", 2, "x".repeat(370)),
  ]);
  assert.match(project([file]).entries[0]?.anchor ?? "", pythonRegex("Which synthetic option\\?"));
});

void test("incremental byte offsets read only complete appended records and retain unknown messages", () => {
  const dir = root();
  const file = join(dir, "session");
  jsonl(file, [msg("assistant", 1, "Question?"), msg("user", 2, "first")]);
  const first = project([file]);
  appendFileSync(file, JSON.stringify(msg("user", 3, "[unknown] second")));
  const partial = project([file], first);
  assert.equal(partial.offsets[file], first.offsets[file]);
  appendFileSync(file, "\n");
  const next = project([file], partial);
  assert.equal(next.entries.length, 2);
  assert.equal(next.entries[1]?.sender, "unknown");
  assert.equal(project([file], next).entries.length, 2);
});

void test("standing file watermark keeps older messages until the file is saved", () => {
  const dir = root();
  const file = join(dir, "standing");
  const now = 100_000_000;
  writeFileSync(file, "literal standing\n");
  const opts = {
    entries: [owner(now - 5 * 3_600_000, "older")],
    standingFiles: [file],
    handoff: "handoff",
    nowMs: now,
    stateRoot: dir,
    key: "test",
  };
  utimesSync(file, (now - 6 * 3_600_000) / 1000, (now - 6 * 3_600_000) / 1000);
  assert.match(render(opts).text, pythonRegex("older"));
  utimesSync(file, (now - 3_600_000) / 1000, (now - 3_600_000) / 1000);
  const text = render(opts).text;
  assert.doesNotMatch(text, pythonRegex("older"));
  assert.match(text, pythonRegex("literal standing\\n"));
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

void test("excludes non-owner records and keeps unresolved malformed quote headers", () => {
  const dir = root();
  const file = join(dir, "session");
  jsonl(file, [
    msg("assistant", 1, "A synthetic previous message"),
    msg("user", 2, "[T3 Code: peer sent this message, not the user]"),
    msg("user", 3, 'Delegated task "sample"'),
    msg("user", 4, "[T3 Code: scheduled]"),
    msg("user", 5, "<system-reminder>sample"),
    { ...msg("user", 6, "meta"), isMeta: true },
    msg("user", 7, [{ type: "tool_result", content: "synthetic" }]),
    msg("user", 8, "[assistant-quote-missing]"),
  ]);
  const entries = project([file]).entries;
  assert.equal(entries.length, 1);
  const entry = entries[0];
  assert.ok(entry);
  assert.equal(entry.anchorResolved, false);
  assert.match(entry.anchor, pythonRegex("UNRESOLVED_QUOTE"));
});

void test("resolves a middle sentence across sessions", () => {
  const dir = root();
  const a = join(dir, "a");
  const b = join(dir, "b");
  jsonl(a, [
    msg("assistant", 1, "Synthetic opening. The middle sentence is unique. Final question?"),
  ]);
  jsonl(b, [msg("user", 2, "[Response: The middle sentence is unique.; ref=opaque] reply")]);
  const entry = project([a, b]).entries[0];
  assert.ok(entry);
  assert.equal(entry.anchorResolved, true);
  assert.match(entry.anchor, pythonRegex("Final question\\?"));
  assert.equal(quoteSnippet("[Assistant-Quote-missing]"), "[Assistant-Quote-missing]");
});

void test("skips and counts unknown untimestamped records between question and reply; retains untimestamped owner turns with warning", () => {
  const dir = root();
  const path = join(dir, "unknown.jsonl");
  jsonl(path, [
    msg("assistant", 1, "Synthetic context before reply. Proceed with option B?"),
    { type: "api-request-blob", message: { role: "user", content: "ignored blob" } },
    { type: "future-harness-meta", message: { role: "assistant", content: "ignored meta" } },
    { type: "custom-event", data: { count: 1 } },
    { type: "user", message: { role: "user", content: "Yes, go ahead" } },
    msg("user", 2, "[Response: Proceed with option B?; ref=opaque] confirmed"),
  ]);
  const res = project([path]);
  assert.equal(res.skippedRecords, 3);
  const [first, second] = res.entries;
  assert.ok(first && second);
  assert.equal(res.entries.length, 2);
  assert.equal(first.ts, 1);
  assert.equal(first.text, "Yes, go ahead");
  assert.equal(first.sender, "owner");
  assert.equal(first.untimestamped, true);
  assert.equal(first.anchorResolved, true);
  assert.match(first.anchor, pythonRegex("Proceed with option B\\?"));
  assert.equal(second.anchorResolved, true);
  assert.match(second.anchor, pythonRegex("Proceed with option B\\?"));
  const [warning] = res.warnings;
  assert.notEqual(warning, undefined);
  assert.equal(res.warnings.length, 1);
  assert.match(warning ?? "", pythonRegex("action:"));
});

void test("retains untimestamped entries after standing file cutoff", () => {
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

void test("uses same session for untimestamped replies and accumulates incremental diagnostics", () => {
  const dir = root();
  const late = join(dir, "late");
  const early = join(dir, "early");
  jsonl(late, [msg("assistant", 20, "LATE other session?")]);
  jsonl(early, [
    msg("assistant", 10, "EARLY question?"),
    { type: "message", message: { role: "user", content: "yes" } },
    { type: "api-request-blob" },
  ]);
  const first = project([late, early]);
  const entry = first.entries[0];
  assert.ok(entry);
  assert.match(entry.anchor, pythonRegex("EARLY question\\?"));
  assert.doesNotMatch(entry.anchor, pythonRegex("LATE"));
  appendFileSync(
    early,
    JSON.stringify({ type: "user", message: { role: "user", content: "again" } }) +
      "\n" +
      JSON.stringify({ type: "future" }) +
      "\n",
  );
  const second = project([late, early], first);
  assert.equal(second.skippedRecords, 2);
  assert.equal(second.warnings.length, 2);
  assert.equal(second.entries[1]?.anchor, entry.anchor);
});
