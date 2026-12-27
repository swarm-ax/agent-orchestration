import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { loadAssets } from "./assets.ts";
import type { YamlValue } from "./yaml.ts";

// Which files `loadAssets` takes for a mapping, and what they hold, against `_read_assets`.
const scripts = new URL("../../../skills/agent-orchestration/scripts", import.meta.url).pathname;
const VALID = [
  "",
  "\n",
  "# c",
  "---\n",
  "--- \n",
  "---\n---\n",
  "...\n",
  "%YAML 1.2\n---\n",
  "{}",
  "{}\n",
  "{ }\n",
  "{\n  }\n",
  "  {}\n",
  "{}\n# c\n",
  "# c\n{}\n",
  "{} # c\n",
  "---\n{}\n",
  "{}\n---\n",
  "---\n{}\n...\n",
  "\ufeff{}\n",
  "{}\r\n",
  "&x {}\n",
  "!t {}\n",
  "null",
  "null\n",
  "~\n",
  "# c\nnull\n",
  "null\na: 1\n",
  "{}\na: 1\n",
  "a: 1",
  "a:\n",
  "---\nfoo: bar\n",
  "  a: 1\nb: 2\n",
  "a: 1\n- b\n",
  ": 1\n",
  "{a}\n",
  "{a: 1, a: 2}\n",
  "{a: 1}}\n",
  "{a: {b: [{c: 1}]}}\n",
  "a: {b: {c: {}}}\n",
  // Python keeps an empty flow item as null and a stray bracket as text.
  "foo: [a,, b]\n",
  "foo: [,a]\n",
  "foo: [a,]\n",
  "foo: [a, b]]\n",
  "foo: [a, b\n",
];
const INVALID = [
  "[]\n",
  "[a]\n",
  "[a\n",
  "[a: 1]\n",
  "[]\na: 1\n",
  "- a\n",
  "- a\nb: 1\n",
  "-\n",
  "a\n",
  "a\nb: 1\n",
  "1\n",
  "true\n",
  "Null\n",
  '""\n',
  '"a: b"\n',
  ">\n",
  "|\n  a: 1\n",
  "--- {}\n",
  "--- null\n",
  "{a: 1\n",
  "{\n}\n",
  "{\n  a: 1\n}\n",
  "? a\n: b\n",
];
const FORMS = [...VALID, ...INVALID];

const plain = (value: YamlValue): unknown => {
  if (value instanceof Map) return Object.fromEntries([...value].map(([k, v]) => [k, plain(v)]));
  return Array.isArray(value) ? value.map(plain) : value;
};
const ORACLE = `import json, sys
sys.path.insert(0, sys.argv[1])
import orch_assets
def read(text):
    with open(sys.argv[2], "w", encoding="utf-8", newline="") as file:
        file.write(text)
    try:
        return orch_assets._read_assets(sys.argv[2])
    except orch_assets._AssetsChoiceError:
        return "invalid"
print(json.dumps([read(text) for text in json.load(sys.stdin)]))`;

void test("loadAssets takes the files for a mapping that Python takes, with the same values", () => {
  const sandbox = mkdtempSync(join(tmpdir(), "assets-roots-"));
  try {
    const script = join(sandbox, "oracle.py");
    writeFileSync(script, ORACLE);
    const done = spawnSync("python3", ["-B", script, scripts, join(sandbox, "a.yaml")], {
      encoding: "utf8",
      input: JSON.stringify(FORMS),
    });
    assert.equal(done.status, 0, done.stderr);
    const python = JSON.parse(done.stdout) as unknown[];
    for (const [at, text] of FORMS.entries()) {
      const load = loadAssets("a.yaml", () => Buffer.from(text));
      const actual = load.ok ? plain(load.assets) : "invalid";
      assert.deepEqual(actual, python[at], JSON.stringify(text));
      assert.equal(load.ok, at < VALID.length, JSON.stringify(text));
      if (!load.ok) assert.equal(load.reason, "not-a-mapping");
    }
  } finally {
    rmSync(sandbox, { recursive: true, force: true });
  }
});
