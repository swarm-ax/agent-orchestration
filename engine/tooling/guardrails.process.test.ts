import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { checkLimits } from "./function-limits.ts";
import { checkJavaScript } from "./js-allowlist.ts";
import { headroom } from "./line-headroom.ts";

void test("JavaScript requires a reasoned exception", (t) => {
  const root = mkdtempSync(join(tmpdir(), "js-allowlist-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(root, "new.mjs"), "");
  assert.match(
    checkJavaScript(root, {}).join(),
    /convert to \.ts or add an entry with a reason to tooling\/js-allowlist.ts/u,
  );
  assert.equal(checkJavaScript(root, { "new.mjs": "fixture" }).length, 0);
  assert.equal(checkJavaScript(root, { "new.mjs": " " }).length, 1);
  mkdirSync(join(root, ".hidden"));
  writeFileSync(join(root, ".hidden", "nested.js"), "");
  assert.match(checkJavaScript(root, { "new.mjs": "fixture" }).join(), /\.hidden\/nested.js/u);
});

void test("oxlint diagnostics enforce function limits and modified switch complexity", (t) => {
  const root = mkdtempSync(join(tmpdir(), "function-limits-process-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const file = join(root, "fixture.ts");
  const cases = Array.from({ length: 25 }, (_, i) => `case ${i}: return ${i};`).join(" ");
  writeFileSync(
    file,
    `function switchOnly(x) { switch (x) { ${cases} } }\nfunction f22(x) { ${"if (x) x++; ".repeat(21)} }\nfunction long() { ${"foo(); ".repeat(76)} }`,
  );
  const result = spawnSync(
    process.execPath,
    ["node_modules/oxlint/bin/oxlint", "-c", "tooling/function-limits.json", "-f", "json", file],
    { encoding: "utf8" },
  );
  assert.equal(result.status, 0, result.stderr);
  const diagnostics = (
    JSON.parse(result.stdout) as { diagnostics: Parameters<typeof checkLimits>[0] }
  ).diagnostics;
  assert.equal(diagnostics.length, 2);
  assert.equal(diagnostics.filter((item) => /f22/u.test(item.message)).length, 1);
  assert.equal(checkLimits(diagnostics).length, 2);
  assert.match(checkLimits(diagnostics).join(), /Split the function/u);
  const cliRoot = mkdtempSync(join(tmpdir(), "limit-fixture-"));
  cpSync(join(process.cwd(), "tooling"), join(cliRoot, "tooling"), { recursive: true });
  cpSync(join(process.cwd(), "package.json"), join(cliRoot, "package.json"));
  symlinkSync(join(process.cwd(), "node_modules"), join(cliRoot, "node_modules"));
  t.after(() => rmSync(cliRoot, { recursive: true, force: true }));
  writeFileSync(join(cliRoot, "fixture.ts"), `function tooLong() { ${"foo(); ".repeat(76)} }`);
  const cli = spawnSync(process.execPath, ["tooling/function-limits.ts"], {
    cwd: cliRoot,
    encoding: "utf8",
  });
  assert.equal(cli.status, 1, cli.stderr);
  assert.match(cli.stderr, /fixture\.ts.*Split the function/u);
});

void test("headroom warns only above ninety percent", (t) => {
  const root = mkdtempSync(join(tmpdir(), "headroom-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const engine = join(root, "engine");
  mkdirSync(engine);
  const file = join(engine, "large.ts");
  writeFileSync(file, "x\n".repeat(360));
  assert.deepEqual(headroom(root, ["engine/large.ts"]), []);
  writeFileSync(file, "x\n".repeat(361));
  assert.match(
    headroom(root, ["engine/large.ts"])[0] ?? "",
    /engine\/large.ts: 361 lines, limit 400; action: split/u,
  );
  assert.deepEqual(headroom(root, []), []);
});

void test("regex plugin detects literals and constructors", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "regex-fixture-"));
  cpSync(join(process.cwd(), ".oxlintrc.json"), join(dir, ".oxlintrc.json"));
  cpSync(join(process.cwd(), "tooling"), join(dir, "tooling"), { recursive: true });
  symlinkSync(join(process.cwd(), "node_modules"), join(dir, "node_modules"));
  mkdirSync(join(dir, "src"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "src", "fixture.ts");
  writeFileSync(file, "export const a = /x/; export const b = new RegExp('x');\n");
  const result = spawnSync(
    process.execPath,
    ["node_modules/oxlint/bin/oxlint", "-f", "json", file],
    { cwd: dir, encoding: "utf8" },
  );
  assert.equal(result.status, 1, result.stderr);
  const diagnostics = (JSON.parse(result.stdout) as { diagnostics: Array<{ code: string }> })
    .diagnostics;
  assert.equal(diagnostics.filter((item) => item.code === "parity(no-raw-regex)").length, 2);
  writeFileSync(file, "export const a = 'x'; export const b = 'x';\n");
  const clean = spawnSync(
    process.execPath,
    ["node_modules/oxlint/bin/oxlint", "-f", "json", file],
    { cwd: dir, encoding: "utf8" },
  );
  assert.equal(clean.status, 0, clean.stderr);
  const cleanDiagnostics = (JSON.parse(clean.stdout) as { diagnostics: Array<{ code: string }> })
    .diagnostics;
  assert.equal(cleanDiagnostics.filter((item) => item.code === "parity(no-raw-regex)").length, 0);
});

void test("scriptc loop rule reports nested patterns in for-of and for-in heads", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "scriptc-loop-fixture-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  cpSync(join(process.cwd(), "tooling"), join(dir, "tooling"), { recursive: true });
  cpSync(".oxlintrc.json", join(dir, ".oxlintrc.json"));
  symlinkSync(join(process.cwd(), "node_modules"), join(dir, "node_modules"));
  mkdirSync(join(dir, "src"));
  const prelude = `
declare function log(...values: unknown[]): void;
const pairs: [string, { a: string }][] = [["key", { a: "reason" }]];
const map = new Map(pairs);
const tiers = new Map<string, [number, number]>();
const record: Record<string, { a: string }> = {};
`;
  const cases = [
    ["map-object", "for (const [k, { a }] of map) log(k, a);", 1, "src/map-object.ts"],
    [
      "map-array",
      "for (const [level, [weight, n]] of tiers) log(level, weight, n);",
      1,
      "src/map-array.ts",
    ],
    ["let-array", "for (let [k, { a }] of pairs) log(k, a);", 1, "src/let-array.ts"],
    ["entries", "for (const [k, { a }] of map.entries()) log(k, a);", 1, "src/entries.ts"],
    [
      "tuple-head",
      "for (const [[k, a], row] of [[['x', 'y'], 1]] as const) log(k, a, row);",
      1,
      "src/tuple-head.ts",
    ],
    [
      "object-head",
      "for (const { id, item: { fields } } of [{ id: 1, item: { fields: 2 } }]) log(id, fields);",
      1,
      "src/object-head.ts",
    ],
    ["default", "for (const [k, { a } = { a: '' }] of pairs) log(k, a);", 1, "src/default.ts"],
    ["rest", "for (const [k, ...[first]] of [['x', 'y']]) log(k, first);", 1, "src/rest.ts"],
    ["for-in", "for (const [k, [first]] in record) log(k, first);", 1, "src/for-in.ts"],
    ["no-call", "for (const [k, { a }] of map) if (a) throw new Error(k);", 1, "src/no-call.ts"],
    [
      "flat-array",
      "for (const [level, wn] of tiers) { const [weight, n] = wn; log(level, weight, n); }",
      0,
      "src/flat-array.ts",
    ],
    [
      "flat-object",
      "for (const [k, info] of map) { const { a } = info; log(k, a); }",
      0,
      "src/flat-object.ts",
    ],
    [
      "one-level",
      "for (const [k, v] of map) log(k, v); for (const { a } of map.values()) log(a);",
      0,
      "src/one-level.ts",
    ],
    [
      "body-nested",
      "for (const entry of map) { const [k, { a }] = entry; log(k, a); }",
      0,
      "src/body-nested.ts",
    ],
    ["test-file", "for (const [k, { a }] of map) log(k, a);", 0, "src/some.test.ts"],
  ] as const;
  for (const [, source, , file] of cases) writeFileSync(join(dir, file), prelude + source);
  const result = spawnSync(
    process.execPath,
    ["node_modules/oxlint/bin/oxlint", "-f", "json", ...cases.map(([, , , file]) => file)],
    { cwd: dir, encoding: "utf8" },
  );
  const { diagnostics } = JSON.parse(result.stdout) as {
    diagnostics: { code: string; filename: string; message: string }[];
  };
  for (const [name, , count, file] of cases) {
    const matches = diagnostics.filter(
      (item) => item.code === "scriptc(no-nested-loop-destructuring)" && item.filename === file,
    );
    assert.equal(matches.length, count, name);
    for (const item of matches) {
      assert.match(item.message, /destructure it in the loop body/u);
      assert.match(item.message, /crash or silently return a wrong number/u);
      assert.ok(item.message.includes("https://github.com/vercel-labs/scriptc/issues/5798"));
    }
  }
});
