import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, test } from "node:test";

import { skillFile } from "./skill-dir.ts";

const box = mkdtempSync(join(tmpdir(), "ao-skill-dir-test-"));
after(() => rmSync(box, { recursive: true, force: true }));

function makeSkill(name: string, withSkillMd = true): string {
  const dir = join(box, name);
  mkdirSync(dir, { recursive: true });
  if (withSkillMd) writeFileSync(join(dir, "SKILL.md"), '---\n  version: "1.2.3"\n---\n');
  return dir;
}

void test("valid AO_SKILL_DIR takes precedence over AO_PYTHON_CLI and module URL", () => {
  const skill = makeSkill("valid-skill");
  const missingCli = join(box, "nonexistent", "scripts", "orch.py");
  assert.equal(
    skillFile("SKILL.md", { AO_SKILL_DIR: skill, AO_PYTHON_CLI: missingCli }),
    join(skill, "SKILL.md"),
  );
});

void test("falls back to AO_PYTHON_CLI and then module URL when AO_SKILL_DIR is unset or empty", () => {
  const skill = makeSkill("cli-skill");
  const cli = join(skill, "scripts", "orch.py");
  mkdirSync(join(skill, "scripts"), { recursive: true });
  writeFileSync(cli, "");
  assert.equal(skillFile("SKILL.md", { AO_PYTHON_CLI: cli }), join(skill, "SKILL.md"));
  assert.equal(
    skillFile("SKILL.md", { AO_SKILL_DIR: "", AO_PYTHON_CLI: cli }),
    join(skill, "SKILL.md"),
  );
  assert.equal(
    skillFile("SKILL.md", {}),
    resolve(import.meta.dirname, "../../skills/agent-orchestration/SKILL.md"),
  );
});

void test("invalid AO_SKILL_DIR values are ignored and fall through to CLI or module tree", () => {
  const cliSkill = makeSkill("fallback-cli");
  const cli = join(cliSkill, "scripts", "orch.py");
  mkdirSync(join(cliSkill, "scripts"), { recursive: true });
  writeFileSync(cli, "");
  const noSkillMd = makeSkill("empty-dir", false);
  const filePath = join(box, "regular-file");
  writeFileSync(filePath, "not a directory\n");
  const missing = join(box, "does-not-exist");

  for (const bad of ["relative/skill", missing, filePath, noSkillMd]) {
    assert.equal(
      skillFile("SKILL.md", { AO_SKILL_DIR: bad, AO_PYTHON_CLI: cli }),
      join(cliSkill, "SKILL.md"),
      `with CLI fallback for ${JSON.stringify(bad)}`,
    );
    assert.equal(
      skillFile("SKILL.md", { AO_SKILL_DIR: bad }),
      resolve(import.meta.dirname, "../../skills/agent-orchestration/SKILL.md"),
      `with module fallback for ${JSON.stringify(bad)}`,
    );
  }
});
