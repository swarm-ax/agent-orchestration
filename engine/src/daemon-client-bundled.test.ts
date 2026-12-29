import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import test from "node:test";

import { checkoutIdentity, directoryId } from "./daemon-client.ts";

function withEnv(vars: Record<string, string | undefined>, fn: () => void): void {
  const prev = new Map<string, string | undefined>();
  for (const [k, v] of Object.entries(vars)) {
    prev.set(k, process.env[k]);
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  try {
    fn();
  } finally {
    for (const [k, v] of prev) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

await test("checkoutIdentity derives shared bundled identity from build stamp and AO_SKILL_DIR", (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "ao-bundled-id-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const nativeDir = join(root, "native");
  const bundleDir = join(root, "bundle");
  const skillDir = join(root, "skill");
  const scriptsDir = join(skillDir, "scripts");
  for (const d of [nativeDir, bundleDir, scriptsDir]) mkdirSync(d, { recursive: true });
  writeFileSync(join(skillDir, "SKILL.md"), '---\nmetadata:\n  version: "2.3.4"\n---\n');
  const hash = "a".repeat(64);
  withEnv(
    {
      COMPILED_ENGINE_SOURCE_HASH: hash,
      AO_BUILD_ENGINE_VERSION: "9.9.9",
      AO_BUILD_SOURCE_TREE: undefined,
      AO_SKILL_DIR: skillDir,
    },
    () => {
      const fromNative = checkoutIdentity(nativeDir, false);
      const fromBundle = checkoutIdentity(bundleDir, false, true);
      assert.deepEqual(fromNative, {
        engine_root: skillDir,
        engine_id: hash,
        scripts_id: directoryId(scriptsDir),
        engine_version: "2.3.4",
      });
      assert.deepEqual(fromBundle, fromNative);
    },
  );
});

await test("checkoutIdentity falls back cleanly for bare bundled dir without SKILL.md", (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "ao-bundled-bare-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const missingSkill = join(root, "no-such-skill");
  const tree = "b".repeat(40);
  withEnv(
    {
      COMPILED_ENGINE_SOURCE_HASH: undefined,
      AO_BUILD_ENGINE_VERSION: "1.2.3",
      AO_BUILD_SOURCE_TREE: tree,
      AO_SKILL_DIR: undefined,
      AO_PYTHON_CLI: join(missingSkill, "scripts", "orch.py"),
    },
    () => {
      const id = checkoutIdentity(root, false, true);
      assert.deepEqual(id, {
        engine_root: root,
        engine_id: tree,
        scripts_id: tree,
        engine_version: "1.2.3",
      });
    },
  );
});

await test("checkoutIdentity names a build stamped only with its version by that version", (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "ao-bundled-version-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  withEnv(
    {
      COMPILED_ENGINE_SOURCE_HASH: undefined,
      AO_BUILD_ENGINE_VERSION: "1.2.3",
      AO_BUILD_SOURCE_TREE: undefined,
      AO_SKILL_DIR: undefined,
      AO_PYTHON_CLI: join(root, "no-such-skill", "scripts", "orch.py"),
    },
    () => {
      assert.doesNotThrow(() => {
        assert.equal(checkoutIdentity(root, false, true).engine_id, "1.2.3");
      });
    },
  );
});

await test("checkoutIdentity preserves checkout identity when src/cli.ts exists", (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "ao-checkout-id-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const engine = join(root, "engine");
  const scripts = join(root, "skills", "agent-orchestration", "scripts");
  mkdirSync(join(engine, "src"), { recursive: true });
  mkdirSync(scripts, { recursive: true });
  writeFileSync(join(engine, "src", "cli.ts"), "");
  writeFileSync(
    join(root, "skills", "agent-orchestration", "SKILL.md"),
    '---\nmetadata:\n  version: "0.9.1"\n---\n',
  );
  withEnv({ COMPILED_ENGINE_SOURCE_HASH: "c".repeat(64) }, () => {
    const id = checkoutIdentity(engine, false);
    assert.deepEqual(id, {
      engine_root: engine,
      engine_id: directoryId(engine),
      scripts_id: directoryId(scripts),
      engine_version: "0.9.1",
    });
  });
});

await test("checkoutIdentity does not realpath a missing root when stamped (F3)", (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "ao-bundled-missing-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const missingEngine = join(root, "build-host", "missing-engine");
  const skillDir = join(root, "skill");
  const scriptsDir = join(skillDir, "scripts");
  mkdirSync(scriptsDir, { recursive: true });
  writeFileSync(join(skillDir, "SKILL.md"), '---\nmetadata:\n  version: "3.4.5"\n---\n');
  const hash = "d".repeat(64);
  withEnv(
    {
      COMPILED_ENGINE_SOURCE_HASH: hash,
      AO_BUILD_ENGINE_VERSION: "9.9.9",
      AO_BUILD_SOURCE_TREE: undefined,
      AO_SKILL_DIR: skillDir,
    },
    () => {
      const expected = {
        engine_root: skillDir,
        engine_id: hash,
        scripts_id: directoryId(scriptsDir),
        engine_version: "3.4.5",
      };
      assert.deepEqual(checkoutIdentity(missingEngine, false), expected);
      assert.deepEqual(checkoutIdentity(missingEngine, false, true), expected);
    },
  );
  const missingSkill = join(root, "no-such-skill");
  withEnv(
    {
      COMPILED_ENGINE_SOURCE_HASH: hash,
      AO_BUILD_ENGINE_VERSION: "1.0.0",
      AO_BUILD_SOURCE_TREE: undefined,
      AO_SKILL_DIR: undefined,
      AO_PYTHON_CLI: join(missingSkill, "scripts", "orch.py"),
    },
    () => {
      assert.deepEqual(checkoutIdentity(missingEngine, false), {
        engine_root: missingEngine,
        engine_id: hash,
        scripts_id: hash,
        engine_version: "1.0.0",
      });
    },
  );
  withEnv(
    {
      COMPILED_ENGINE_SOURCE_HASH: undefined,
      AO_BUILD_ENGINE_VERSION: undefined,
      AO_BUILD_SOURCE_TREE: undefined,
    },
    () => {
      assert.throws(() => checkoutIdentity(missingEngine, false), { code: "ENOENT" });
    },
  );
});

await test("checkoutIdentity treats versioned sibling SKILL.md without src/cli.ts as checkout unless forceBundled (F5)", (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "ao-fixture-checkout-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const engine = join(root, "other", "engine");
  const skill = join(root, "other", "skills", "agent-orchestration");
  const scripts = join(skill, "scripts");
  mkdirSync(engine, { recursive: true });
  mkdirSync(scripts, { recursive: true });
  writeFileSync(join(skill, "SKILL.md"), 'version: "fixture-version"\n');
  const hash = "e".repeat(64);
  withEnv(
    {
      COMPILED_ENGINE_SOURCE_HASH: hash,
      AO_BUILD_ENGINE_VERSION: "9.9.9",
      AO_BUILD_SOURCE_TREE: undefined,
      AO_SKILL_DIR: skill,
    },
    () => {
      assert.deepEqual(checkoutIdentity(engine, false), {
        engine_root: engine,
        engine_id: directoryId(engine),
        scripts_id: directoryId(scripts),
        engine_version: "fixture-version",
      });
      assert.deepEqual(checkoutIdentity(engine, false, true), {
        engine_root: skill,
        engine_id: hash,
        scripts_id: directoryId(scripts),
        engine_version: "fixture-version",
      });
    },
  );
});
