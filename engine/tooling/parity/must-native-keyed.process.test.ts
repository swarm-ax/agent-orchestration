import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import test, { after } from "node:test";
import { fileURLToPath } from "node:url";

import { fakeZig } from "../engine-inputs.fixture.ts";
import { KEYED_PYTHON, keyedSharesPython, keyedStaysPython } from "./must-native-keyed.ts";

const dir = mkdtempSync(join(tmpdir(), "must-native-keyed-test-"));
after(() => rmSync(dir, { recursive: true, force: true }));
const fallsBack = 'exec python3 -I "$AO_PYTHON_CLI" "$@"';

/** A stand-in for the native binary: `first` handles `log`, and the rest falls to Python. */
function binary(name: string, first = ""): string {
  const path = join(dir, name);
  writeFileSync(path, `#!/bin/sh\ncase "$1" in\n${first}\n*) ${fallsBack} ;;\nesac\n`);
  chmodSync(path, 0o755);
  return path;
}

void test("a keyed call must fall to Python silently until the binary owns the receipts", () => {
  assert.deepEqual(keyedStaysPython(binary("native")), []);
  assert.deepEqual(
    KEYED_PYTHON.map(([command]) => command),
    ["log", "item", "operator-turn"],
  );
  const cases = {
    answers: "log) echo recorded ;;",
    speaks: `log) echo note >&2; ${fallsBack} ;;`,
    writes: `log) echo row >> "$HOME/.config/agent-orchestration/ledger.jsonl"; ${fallsBack} ;;`,
  };
  for (const [name, body] of Object.entries(cases)) {
    const problems = keyedStaysPython(binary(name, body));
    assert.equal(problems.length, 1, name);
    assert.match(problems[0] ?? "", /^log .*remove the row from KEYED_PYTHON$/u);
  }
});

// The receipt lock is flock(1), which only Linux has; without it the bundle defers to Python.
const linux = { skip: process.platform !== "linux" };

void test("the built Node bundle shares Python's receipt lock and store", linux, async () => {
  const bundle = join(dir, "agent-orchestration-node.mjs");
  const build = fileURLToPath(new URL("../build-node-bundle.ts", import.meta.url));
  execFileSync(process.execPath, [build, bundle], {
    env: {
      ...process.env,
      PATH: fakeZig(dir),
      AO_BUILD_ENGINE_VERSION: "0.0.1",
      AO_BUILD_SOURCE_TREE: "a".repeat(40),
    },
    stdio: "pipe",
  });
  const wrapper = binary("bundle");
  writeFileSync(wrapper, `#!/bin/sh\nexec "${process.execPath}" "${bundle}" "$@"\n`);
  assert.deepEqual(await keyedSharesPython(wrapper), []);
});

void test("an engine without Python's receipts fails the shared-receipt proof", linux, async () => {
  const problems = await keyedSharesPython(binary("lockless", "*) echo recorded ;;"));
  assert.match(problems.join("\n"), /did not wait for the held receipt lock|did not replay/u);
});
