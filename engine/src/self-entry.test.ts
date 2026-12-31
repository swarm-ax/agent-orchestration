import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { envCheckoutRoot, isCheckoutRoot, ownerRoot, selfEntry } from "./self-entry.ts";

await test("selfEntry returns src/cli.ts in a source checkout", () => {
  const expected = resolve(join(dirname(fileURLToPath(import.meta.url)), "cli.ts"));
  assert.equal(selfEntry(), expected);
});

await test("isCheckoutRoot checks for src/cli.ts", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "ao-self-entry-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  assert.equal(isCheckoutRoot(dir), false);
  mkdirSync(join(dir, "src"), { recursive: true });
  assert.equal(isCheckoutRoot(dir), false);
  writeFileSync(join(dir, "src", "cli.ts"), "");
  assert.equal(isCheckoutRoot(dir), true);
});

await test("envCheckoutRoot and ownerRoot align bundled runs inside a checkout (F4)", (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "ao-owner-root-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const checkout = join(root, "checkout");
  const engine = join(checkout, "engine");
  const linked = join(root, "linked-checkout");
  const emptyDir = join(root, "empty");
  const skill = join(root, "installed-skill");
  mkdirSync(join(engine, "src"), { recursive: true });
  writeFileSync(join(engine, "src", "cli.ts"), "");
  symlinkSync(checkout, linked);
  mkdirSync(emptyDir, { recursive: true });
  mkdirSync(skill, { recursive: true });
  writeFileSync(join(skill, "SKILL.md"), 'version: "1.0.0"\n');

  assert.equal(envCheckoutRoot({}), undefined);
  assert.equal(envCheckoutRoot({ AO_ENGINE_DIR: "relative/engine" }), undefined);
  assert.equal(envCheckoutRoot({ AO_ENGINE_DIR: join(root, "missing") }), undefined);
  assert.equal(envCheckoutRoot({ AO_ENGINE_DIR: emptyDir }), undefined);
  assert.equal(envCheckoutRoot({ AO_ENGINE_DIR: engine }), engine);

  const sourceOwner = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
  assert.equal(ownerRoot({ AO_ENGINE_DIR: emptyDir, AO_SKILL_DIR: skill }, false), sourceOwner);
  assert.equal(ownerRoot({ AO_ENGINE_DIR: engine, AO_SKILL_DIR: skill }, true), checkout);
  assert.equal(
    ownerRoot({ AO_ENGINE_DIR: join(linked, "engine"), AO_SKILL_DIR: skill }, true),
    checkout,
  );
  assert.equal(ownerRoot({ AO_ENGINE_DIR: emptyDir, AO_SKILL_DIR: skill }, true), skill);
  assert.equal(ownerRoot({ AO_SKILL_DIR: skill }, true), skill);
});
