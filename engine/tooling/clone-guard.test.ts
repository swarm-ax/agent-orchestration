import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";

import { APPROVED_CLONES, scanEngineForClones, scanSourceForClones } from "./clone-guard.ts";
import { scanEngineForDirectForgeCalls } from "./forge-call-guard.ts";

function summarize(prefix: string, rename: string): string {
  return [
    `export function ${prefix}Summary(${rename}: number[], limit: number): string {`,
    "  const parts: string[] = [];",
    "  let total = 0;",
    `  for (const item of ${rename}) {`,
    "    if (item < 0) continue;",
    "    total += item;",
    "    if (total > limit) {",
    '      parts.push("over:" + String(total));',
    "      break;",
    "    }",
    '    parts.push("ok:" + String(item));',
    "  }",
    '  return parts.join(",") + "|" + String(total);',
    "}",
  ].join("\n");
}

void test("detects a structural clone across files even with renamed identifiers", () => {
  const violations = scanSourceForClones({
    "src/a.ts": summarize("alpha", "values"),
    "src/b.ts": `// copied\n${summarize("beta", "numbers")}`,
  });
  assert.equal(violations.length, 1);
  const [v] = violations;
  assert.deepEqual(
    [v?.first.file, v?.first.line, v?.second.file, v?.second.line],
    ["src/a.ts", 1, "src/b.ts", 2],
  );
  assert.match(v?.hash ?? "", /^[0-9a-f]{12}$/u);
});

void test("detects a clone inside one file and reports only the outermost function", () => {
  const body = summarize("one", "values");
  const wrapped = (name: string): string =>
    `export function ${name}() {\n${body.replace("one", name)}\n  return ${name}Summary([], 1);\n}`;
  const violations = scanSourceForClones({ "src/w.ts": `${wrapped("x")}\n${wrapped("x")}` });
  assert.equal(violations.length, 1);
  assert.equal(violations[0]?.first.line, 1);
});

void test("changed literals or property names are not clones", () => {
  const changedLiteral = summarize("gamma", "values").replace('"over:"', '"past:"');
  const changedMethod = summarize("delta", "values").replace("parts.join", "parts.concat");
  assert.deepEqual(
    scanSourceForClones({
      "src/a.ts": summarize("alpha", "values"),
      "src/b.ts": changedLiteral,
      "src/c.ts": changedMethod,
    }),
    [],
  );
});

void test("functions below the node or line threshold are allowed", () => {
  const small = "export function pick(a: number, b: number) {\n  return a > b ? a : b;\n}";
  assert.deepEqual(scanSourceForClones({ "src/a.ts": small, "src/b.ts": small }), []);
  const dense = `export const f = (a: number) => ${Array.from({ length: 30 }, (_, i) => `a + ${i}`).join(" + ")};`;
  assert.deepEqual(scanSourceForClones({ "src/a.ts": dense, "src/b.ts": dense }), []);
});

void test("approved hashes pass, test and declaration files are skipped, bad syntax is ignored", () => {
  const sources = { "src/a.ts": summarize("alpha", "v"), "src/b.ts": summarize("beta", "w") };
  const [violation] = scanSourceForClones(sources);
  assert.ok(violation);
  assert.deepEqual(scanSourceForClones(sources, { [violation.hash]: "Test allowlist entry." }), []);
  assert.deepEqual(
    scanSourceForClones({
      "src/a.ts": summarize("alpha", "v"),
      "src/b.test.ts": summarize("beta", "w"),
      "src/c.d.ts": summarize("gamma", "x"),
    }),
    [],
  );
  assert.deepEqual(
    scanSourceForClones({
      "src/broken.ts": "export function (((",
      "src/ok.ts": "export const a = 1;",
    }),
    [],
  );
});

void test("engine source has no unapproved clones and no direct forge calls", () => {
  const engineRoot = join(import.meta.dirname, "..");
  assert.deepEqual(scanEngineForClones(engineRoot), []);
  for (const [hash, reason] of Object.entries(APPROVED_CLONES)) {
    assert.match(hash, /^[0-9a-f]{12}$/u);
    assert.ok(reason.length > 0);
  }
  assert.deepEqual(scanEngineForDirectForgeCalls(engineRoot), []);
});
