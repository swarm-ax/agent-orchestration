// A3a of #617: whether `_store_imported_report` could act on this host, decided before the round's
// write, case by case. The round runs in the engine only where Python's store does nothing: settings
// absent or null with `swarmready` not on PATH, or settings with `enabled: false`. Any other setting,
// however malformed, defers to Python.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

import { parseAssets } from "../../core/assets.ts";
import { evidenceStore, pyWhich, storeCouldAct } from "./evidence-store.ts";
import { Defer } from "./report-text.ts";

const temp = mkdtempSync(join(tmpdir(), "ao-evidence-"));
after(() => rmSync(temp, { recursive: true, force: true }));
/** A directory per lookup: the store, nothing, a store that cannot run, a directory by its name, and a second store. */
const [bin, empty, plain, dir, first] = ["bin", "empty", "plain", "dir", "first"].map((name) => {
  const at = join(temp, name);
  mkdirSync(at);
  return at;
}) as [string, string, string, string, string];
writeFileSync(join(bin, "swarmready"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
writeFileSync(join(first, "swarmready"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
writeFileSync(join(plain, "swarmready"), "#!/bin/sh\nexit 0\n", { mode: 0o644 });
mkdirSync(join(dir, "swarmready"));

const assets = (text: string) => {
  const load = parseAssets(text, "assets.yaml");
  assert.ok(load.ok, text);
  return load.assets;
};
const store = (settings: string) => assets(`preferences:\n  evidence_store: ${settings}\n`);
const ABSENT = [
  "",
  "preferences: {}\n",
  "preferences: x\n",
  "preferences:\n  evidence_store: null\n",
  "preferences:\n  evidence_store:\n",
];

void test("shutil.which: the first executable file named swarmready on PATH, in PATH order", () => {
  for (const [path, found] of [
    [bin, join(bin, "swarmready")],
    [`${empty}:${bin}`, join(bin, "swarmready")],
    [`${plain}:${dir}:${bin}`, join(bin, "swarmready")],
    [`${bin}:${bin}`, join(bin, "swarmready")],
    [`${first}:${bin}`, join(first, "swarmready")],
    [`${bin}:${first}`, join(bin, "swarmready")],
    [empty, undefined],
    [plain, undefined],
    [dir, undefined],
    ["", undefined],
  ] as const)
    assert.equal(pyWhich("swarmready", path), found, path);
  assert.throws(
    () => pyWhich("swarmready", undefined),
    (error) => error instanceof Defer && error.message === "shutil.which reads CS_PATH",
  );
});

void test("shutil.which: an empty PATH finds nothing; an empty entry is the working directory", () => {
  const cwd = process.cwd();
  process.chdir(bin);
  try {
    assert.equal(pyWhich("swarmready", ""), undefined);
    assert.equal(pyWhich("swarmready", `:${empty}`), "swarmready");
    assert.equal(pyWhich("swarmready", `${empty}:`), "swarmready");
  } finally {
    process.chdir(cwd);
  }
});

void test("settings absent or null: the store could act where _ready finds swarmready", () => {
  for (const text of ABSENT) {
    assert.equal(storeCouldAct(assets(text), bin), true, text);
    assert.equal(storeCouldAct(assets(text), `${plain}:${bin}`), true, text);
    for (const path of [empty, plain, dir, ""])
      assert.equal(storeCouldAct(assets(text), path), false, text);
    assert.throws(() => storeCouldAct(assets(text), undefined), Defer, text);
  }
});

void test("enabled: false acts nowhere, whatever else the settings hold", () => {
  for (const settings of [
    "{enabled: false}",
    '{enabled: false, command: "\'x", bogus: 1}',
    '{enabled: false, command: "caf\u00e9"}',
    "{enabled: false, timeout_seconds: 99}",
  ])
    for (const path of [bin, empty, undefined])
      assert.equal(storeCouldAct(store(settings), path), false, settings);
});

void test("any other evidence_store could act, so the round defers to Python", () => {
  for (const settings of [
    "{enabled: true}",
    "{enabled: auto}",
    "{}",
    "{command: swarmready}",
    "{enabled: true, command: absent}",
    '"off"',
    "[]",
    "{enabled: 0}",
    '{enabled: "false"}',
    '{command: "caf\u00e9"}',
    '{command: "\'x"}',
    "{repo: bad}",
  ])
    // No lookup decides these: an unset PATH answers the same.
    for (const path of [bin, empty, undefined])
      assert.equal(storeCouldAct(store(settings), path), true, settings);
});

void test("evidenceStore: the round's predicate, on the PATH it was given", () => {
  assert.equal(evidenceStore({ path: empty })({ map: assets("") }), false);
  assert.equal(evidenceStore({ path: bin })({ map: assets("") }), true);
  assert.equal(evidenceStore({ path: bin })({ map: store("{enabled: false}") }), false);
});
