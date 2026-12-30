import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";

import { KEYED_PYTHON, keyedStaysPython } from "./must-native-keyed.ts";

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
