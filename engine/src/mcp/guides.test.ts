import assert from "node:assert/strict";
import test from "node:test";

import { guideTopics, readGuide } from "./guides.ts";
import { ToolInputError } from "./ops.ts";

await test("guides are the judgment references, not the changelogs", () => {
  const topics = guideTopics();
  for (const name of ["review", "escalation", "repo-policy", "supervision"]) {
    assert.ok(topics.includes(name), name);
  }
  assert.equal(
    topics.some((name) => name.startsWith("changelog")),
    false,
  );
});

await test("a guide returns the reference bytes and a card returns one section", () => {
  const whole = readGuide("escalation");
  assert.ok(whole.startsWith("# Quality escalation"));
  const card = readGuide("escalation", "triggers-and-command");
  assert.ok(card.startsWith("[Triggers and command]"));
  assert.ok(card.length < whole.length);
});

await test("unknown topics, traversal and missing cards name the next action", () => {
  for (const topic of ["nope", "../SKILL", "review/../escalation", "", "review.md", "changelog"]) {
    assert.throws(
      () => readGuide(topic),
      (error) =>
        error instanceof ToolInputError && error.message.startsWith("action: pass topic as one of"),
    );
  }
  assert.throws(
    () => readGuide("review", "no-such-section"),
    (error) =>
      error instanceof ToolInputError && error.message.includes("omit name for the whole guide"),
  );
});
