import assert from "node:assert/strict";
import { mkdtempSync, renameSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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

await test("guide cache refreshes after add, in-place edit, rename, and removal", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "ao-guides-cache-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const alpha = join(dir, "alpha.md");
  const beta = join(dir, "beta.md");
  writeFileSync(alpha, "# Alpha\nv1\n");
  utimesSync(alpha, 10, 10);

  const first = guideTopics(dir);
  assert.deepEqual(first, ["alpha"]);
  // Mutating the returned array must not poison the cached topic list.
  first.push("poison");
  assert.deepEqual(guideTopics(dir), ["alpha"]);
  assert.equal(readGuide("alpha", undefined, dir), "# Alpha\nv1\n");

  // Add a guide.
  writeFileSync(beta, "# Beta\nhello\n");
  assert.deepEqual(guideTopics(dir), ["alpha", "beta"]);
  assert.equal(readGuide("beta", undefined, dir), "# Beta\nhello\n");

  // Edit in place with the same mtime (ctimeNs and size still change).
  writeFileSync(alpha, "# Alpha\nversion two\n");
  utimesSync(alpha, 10, 10);
  assert.equal(readGuide("alpha", undefined, dir), "# Alpha\nversion two\n");

  // Atomic replacement with the same mtime and same length (ino changes).
  const tmp = join(dir, "alpha.tmp");
  writeFileSync(tmp, "# Alpha\nversion SIX\n");
  utimesSync(tmp, 10, 10);
  renameSync(tmp, alpha);
  assert.equal(readGuide("alpha", undefined, dir), "# Alpha\nversion SIX\n");

  // Remove a guide.
  rmSync(beta);
  assert.deepEqual(guideTopics(dir), ["alpha"]);
  assert.throws(() => readGuide("beta", undefined, dir), ToolInputError);
});
