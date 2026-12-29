import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

import { recordScope } from "./scope-store.ts";

const box = mkdtempSync(join(tmpdir(), "ao-scope-store-test-"));
after(() => rmSync(box, { recursive: true, force: true }));

const ROW = {
  event: "implementation",
  repo: "example/app",
  ref: "branch-1",
  base: "0123456789abcdef",
  head: "fedcba9876543210",
  role: "implementer",
  provider: "openai",
  model: "gpt-test",
  effort: "medium",
  family: "gpt",
};

function withSkillDir<T>(value: string | undefined, fn: () => T): T {
  const prev = process.env.AO_SKILL_DIR;
  try {
    if (value === undefined) delete process.env.AO_SKILL_DIR;
    else process.env.AO_SKILL_DIR = value;
    return fn();
  } finally {
    if (prev === undefined) delete process.env.AO_SKILL_DIR;
    else process.env.AO_SKILL_DIR = prev;
  }
}

void test("recordScope surfaces invalid AO_SKILL_DIR instead of deferring", () => {
  const dir = join(box, "bad-skill");
  mkdirSync(dir, { recursive: true });
  const ledger = join(dir, "ledger.jsonl");
  const missing = join(box, "missing-skill");
  const result = withSkillDir(missing, () =>
    recordScope(ledger, { map: new Map(), text: "" }, {}, ROW, "2026-12-01T00:00:00Z", [
      "action: ok",
    ]),
  );
  assert.equal(result.status, "handled");
  assert.equal(result.exitCode, 1);
  assert.ok(result.stdout.startsWith("action: ") && result.stdout.includes("AO_SKILL_DIR"));
});

void test("recordScope surfaces unreadable skill version instead of deferring", () => {
  const skill = join(box, "no-version-skill");
  mkdirSync(skill, { recursive: true });
  writeFileSync(join(skill, "SKILL.md"), "---\nname: agent-orchestration\n---\n");
  const ledger = join(box, "no-version-ledger", "ledger.jsonl");
  const result = withSkillDir(skill, () =>
    recordScope(ledger, { map: new Map(), text: "" }, {}, ROW, "2026-12-01T00:00:00Z", [
      "action: ok",
    ]),
  );
  assert.equal(result.status, "handled");
  assert.equal(result.exitCode, 1);
  assert.ok(result.stdout.startsWith("action: ") && result.stdout.includes("AO_SKILL_DIR"));
});

void test("recordScope succeeds with a valid AO_SKILL_DIR", () => {
  const skill = join(box, "good-skill");
  mkdirSync(skill, { recursive: true });
  writeFileSync(join(skill, "SKILL.md"), '---\n  version: "1.2.3"\n---\n');
  const ledger = join(box, "good-ledger", "ledger.jsonl");
  const result = withSkillDir(skill, () =>
    recordScope(
      ledger,
      { map: new Map(), text: "" },
      { HOME: box, PATH: process.env.PATH ?? "" },
      ROW,
      "2026-12-01T00:00:00Z",
      ["action: ok"],
    ),
  );
  assert.equal(result.status, "handled");
  assert.equal(result.exitCode, 0);
  assert.equal(
    result.stdout,
    "implementation receipt: branch-1 0123456789abcdef..fedcba9876543210; implementer gpt\naction: ok\n",
  );
  assert.ok(readFileSync(ledger, "utf8").includes('"skill_version":"1.2.3"'));
});
