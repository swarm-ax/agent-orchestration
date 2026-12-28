import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { parseField } from "./policy-fields.ts";
import { guarded, handled } from "./types.ts";

const parser = new URL(
  "../../../../skills/agent-orchestration/scripts/orch_policy_parser.py",
  import.meta.url,
).pathname;
const script = `import importlib.util, json, sys
s = importlib.util.spec_from_file_location('parser', sys.argv[1])
m = importlib.util.module_from_spec(s)
s.loader.exec_module(m)
print(json.dumps(m._parse_models_field(sys.argv[2], set())))`;

for (const [value, deferred] of [
  ["ui → family:anthropic", false],
  ["ui -> family:OPENAI (note)", false],
  ["ui → family:a (nested (note)); tests -> family:b", false],
  ["ui → family:a ()", false],
  ["→ family:a", true],
  ["ui → family:!", true],
  ["ui → family:a (unbalanced", true],
  ["ui → family:a (x) trailing", true],
  ["ui → unknown", true],
  ["free text", true],
  ["ui → family:a ([a](b))", true],
] as const) {
  await test(`Models parity: ${value}`, () => {
    const home = mkdtempSync(join(tmpdir(), "models-parity-"));
    try {
      const result = spawnSync("python3", ["-I", "-c", script, parser, value], {
        encoding: "utf8",
        env: { HOME: home, PATH: process.env.PATH, PYTHONDONTWRITEBYTECODE: "1" },
      });
      assert.equal(result.status, 0, result.stderr);
      const [items, warnings, errors] = JSON.parse(result.stdout) as [
        { task: string; family: string; note: string | null }[],
        string[],
        string[],
      ];
      const actual = guarded(() => {
        const field = parseField("Models", value, home);
        assert.deepEqual(field.errors, errors);
        assert.deepEqual(warnings, []);
        const compact = items.map((item) => `${item.task} → family:${item.family}`);
        const full = items.map(
          (item, at) =>
            compact[at] + (item.note !== null && item.note !== "" ? ` (${item.note})` : ""),
        );
        assert.deepEqual(field.list, [compact, full]);
        return handled(0, []);
      });
      assert.equal(actual.kind, deferred ? "defer" : "handled");
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
}
