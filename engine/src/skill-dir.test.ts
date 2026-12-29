import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, test } from "node:test";

import { SkillDirError, skillFile } from "./skill-dir.ts";

const box = mkdtempSync(join(tmpdir(), "ao-skill-dir-test-"));
after(() => rmSync(box, { recursive: true, force: true }));

function makeSkill(name: string, withSkillMd = true): string {
  const dir = join(box, name);
  mkdirSync(dir, { recursive: true });
  if (withSkillMd) writeFileSync(join(dir, "SKILL.md"), '---\n  version: "1.2.3"\n---\n');
  return dir;
}

function withEnv<T>(vars: Record<string, string | undefined>, fn: () => T): T {
  const saved = new Map<string, string | undefined>();
  for (const [k, v] of Object.entries(vars)) {
    saved.set(k, process.env[k]);
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  try {
    return fn();
  } finally {
    for (const [k, v] of saved) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

void test("AO_SKILL_DIR takes precedence over AO_PYTHON_CLI and module URL", () => {
  const skill = makeSkill("valid-skill");
  const missingCli = join(box, "nonexistent", "scripts", "orch.py");
  withEnv({ AO_SKILL_DIR: skill, AO_PYTHON_CLI: missingCli }, () => {
    assert.equal(skillFile("SKILL.md"), join(skill, "SKILL.md"));
  });
});

void test("falls back to AO_PYTHON_CLI and then module URL when AO_SKILL_DIR is unset or empty", () => {
  const skill = makeSkill("cli-skill");
  const cli = join(skill, "scripts", "orch.py");
  mkdirSync(join(skill, "scripts"), { recursive: true });
  writeFileSync(cli, "");
  withEnv({ AO_SKILL_DIR: undefined, AO_PYTHON_CLI: cli }, () => {
    assert.equal(skillFile("SKILL.md"), join(skill, "SKILL.md"));
  });
  withEnv({ AO_SKILL_DIR: "", AO_PYTHON_CLI: cli }, () => {
    assert.equal(skillFile("SKILL.md"), join(skill, "SKILL.md"));
  });
  withEnv({ AO_SKILL_DIR: undefined, AO_PYTHON_CLI: undefined }, () => {
    assert.equal(
      skillFile("SKILL.md"),
      resolve(import.meta.dirname, "../../skills/agent-orchestration/SKILL.md"),
    );
  });
});

void test("invalid AO_SKILL_DIR fails with SkillDirError naming AO_SKILL_DIR", () => {
  const noSkillMd = makeSkill("empty-dir", false);
  const filePath = join(box, "regular-file");
  writeFileSync(filePath, "not a directory\n");
  const missing = join(box, "does-not-exist");

  for (const bad of ["relative/skill", missing, filePath, noSkillMd]) {
    withEnv({ AO_SKILL_DIR: bad }, () => {
      assert.throws(
        () => skillFile("SKILL.md"),
        (err: unknown) => err instanceof SkillDirError && err.message.includes("AO_SKILL_DIR"),
        `expected SkillDirError for ${JSON.stringify(bad)}`,
      );
    });
  }
});
