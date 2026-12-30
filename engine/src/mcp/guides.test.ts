import assert from "node:assert/strict";
import {
  mkdirSync,
  mkdtempSync,
  renameSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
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

  // Symlinked directory reflects target replacement on next call.
  const link = join(dir, "refs-link");
  const targetA = join(dir, "target-a");
  const targetB = join(dir, "target-b");
  mkdirSync(targetA);
  mkdirSync(targetB);
  writeFileSync(join(targetA, "one.md"), "# One\n");
  writeFileSync(join(targetB, "two.md"), "# Two\n");
  symlinkSync(targetA, link);
  assert.deepEqual(guideTopics(link), ["one"]);
  rmSync(link);
  symlinkSync(targetB, link);
  assert.deepEqual(guideTopics(link), ["two"]);
});

await test("a listed guide whose file cannot be read preserves the raw ENOENT error", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "ao-guides-enoent-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  symlinkSync(join(dir, "missing-target.md"), join(dir, "dangling.md"));
  assert.deepEqual(guideTopics(dir), ["dangling"]);
  assert.throws(
    () => readGuide("dangling", undefined, dir),
    (error) =>
      error instanceof Error &&
      "code" in error &&
      error.code === "ENOENT" &&
      !(error instanceof ToolInputError),
  );
});

await test("guideTopics and readGuide honor AO_SKILL_DIR when no explicit dir is passed", (t) => {
  const skill = mkdtempSync(join(tmpdir(), "ao-guides-skill-"));
  t.after(() => rmSync(skill, { recursive: true, force: true }));
  mkdirSync(join(skill, "references"), { recursive: true });
  writeFileSync(join(skill, "SKILL.md"), '---\nmetadata:\n  version: "1.0.0"\n---\n');
  writeFileSync(join(skill, "references", "custom.md"), "# Custom Guide\nbody\n");
  const prev = process.env.AO_SKILL_DIR;
  process.env.AO_SKILL_DIR = skill;
  t.after(() => {
    if (prev === undefined) delete process.env.AO_SKILL_DIR;
    else process.env.AO_SKILL_DIR = prev;
  });
  assert.deepEqual(guideTopics(), ["custom"]);
  assert.equal(readGuide("custom"), "# Custom Guide\nbody\n");
});
