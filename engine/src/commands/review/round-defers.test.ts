// #617 P4a: the round-input reads answer or defer where the differentials cannot look: an unread
// install version, a Skill-version Python holds, non-ASCII in a strict repr, numbers past a double
// and land-check's own input.
import assert from "node:assert/strict";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { mock, test } from "node:test";

import { parseAssets } from "../../core/assets.ts";
import { PyValueError } from "../landing/forge/errors.ts";
import { compatibility, projectOptions, reviewFixCommand, reviewOptions } from "./entry.ts";
import { Defer, held } from "./report-text.ts";

/** A checkout folder whose AGENTS.md holds the Orchestration `bullets`, removed afterwards. */
function checkout<T>(bullets: string, work: (dir: string) => T): T {
  const dir = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), "round-defers-")));
  fs.writeFileSync(join(dir, "AGENTS.md"), `# A\n\n## Orchestration\n\n${bullets}\n`);
  try {
    return work(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/** `work()` while the engine's SKILL.md reads as `skill` (a throw when undefined). */
function withSkill<T>(skill: string | undefined, work: () => T): T {
  const original = fs.readFileSync;
  mock.method(fs, "readFileSync", (...args: Parameters<typeof fs.readFileSync>) => {
    if (basename(String(args[0])) !== "SKILL.md") return original(...args);
    if (skill === undefined) throw Object.assign(new Error("EACCES"), { code: "EACCES" });
    return skill;
  });
  syncBuiltinESMExports();
  try {
    return work();
  } finally {
    mock.restoreAll();
    syncBuiltinESMExports();
  }
}

void test("an install version the engine cannot read defers as review's Defer", () => {
  checkout("- Skill-version: >=0.1.0", (dir) => {
    for (const skill of [undefined, "---\nname: agent-orchestration\n---\n"])
      withSkill(skill, () => assert.throws(() => compatibility(dir), Defer));
  });
});

void test("held() drops the queued line when the install version cannot be read", () => {
  const printed: string[] = [];
  const out = {
    print: (line: string) => void printed.push(line),
    write: (run: () => void) => run(),
  };
  checkout("- Skill-version: >=0.1.0", (dir) =>
    withSkill(undefined, () =>
      assert.throws(
        () =>
          held(out, (queued) => {
            queued.print("queued");
            compatibility(dir);
          }),
        Defer,
      ),
    ),
  );
  assert.deepEqual(printed, []);
});

void test("a Skill-version major with a leading zero holds as Python does", () => {
  const hold =
    "edit AGENTS.md: replace the Skill-version declaration with one '- Skill-version: >=X.Y.Z' " +
    "line using the required release numbers";
  checkout("- Skill-version: >=01.0.0", (dir) => assert.equal(compatibility(dir), hold));
});

void test("strict Review-options defer a non-ASCII repr and raise an ASCII one", () => {
  checkout(`- Review-options: {"max_rounds": "\u00e9"}`, (dir) =>
    assert.throws(() => projectOptions(dir, true), Defer),
  );
  checkout(`- Review-options: {"max_rounds": "x"}`, (dir) =>
    assert.throws(
      () => projectOptions(dir, true),
      (error) =>
        error instanceof PyValueError &&
        error.message.startsWith(`repair Review-options value '{"max_rounds": "x"}' in ${dir}/`),
    ),
  );
});

void test("a review count no double holds defers", () => {
  for (const digits of [310, 5000]) {
    const text = `preferences:\n  review:\n    max_self_passes: ${"9".repeat(digits)}\n`;
    const load = parseAssets(text, "/assets.yaml");
    assert.ok(load.ok);
    assert.throws(() => reviewOptions({ map: load.assets, text, harness: null }, {}), Defer);
  }
});

void test("land-check's fix command defers: Python's input there is its target", () => {
  const spec = {
    repoDir: "/w",
    repo: "",
    ref: "https:-github.com-o-r-pull-5",
    base: null,
    head: null,
    delta: null,
    rebase: null,
    resolves: [],
  };
  const a = { cmd: "land-check", target: "https://github.com/o/r/pull/5", ref: null };
  assert.throws(() => reviewFixCommand(a, spec), Defer);
});
