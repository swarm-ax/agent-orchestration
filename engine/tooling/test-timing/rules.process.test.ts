import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  cpSync,
  globSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, relative } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const engine = fileURLToPath(new URL("../../", import.meta.url));
const oxlint = join(engine, "node_modules/oxlint/bin/oxlint");
void test("timing rules, aliases and the behaviour scenario", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "timing-fixtures-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const files: string[] = [];
  const add = (name: string, source: string) => {
    const path = join(dir, name);
    writeFileSync(path, source);
    files.push(path);
  };
  add(
    "node-alias.test.ts",
    `import { test as check } from 'node:test';\ncheck('a', { timeout: 10 }, ctx => { ctx.skip(); });\n`,
  );
  add(
    "safe.test.ts",
    `import test from 'node:test';\ntest('ok', {timeout: 5000, skip: false}, () => { server.listen(0); });\n`,
  );
  add(
    "safe.process.test.ts",
    `import { spawn } from 'node:child_process';\nsetTimeout(() => {}, 10); server.listen(3000);\n`,
  );
  add("safe.perf.test.ts", `import { spawnSync } from 'node:child_process';\nvoid spawnSync;\n`);
  add("unit-child.test.ts", `import { spawnSync } from 'node:child_process';\nvoid spawnSync;\n`);
  add(
    "imports.test.ts",
    `import { setTimeout as delay } from 'node:timers/promises';\nimport { existsSync as exists } from 'node:fs';\nimport { strictEqual as eq } from 'node:assert';\ndelay(1000); while (exists('x')) {} eq(Date.now(), 0);\n`,
  );
  add(
    "variants.test.ts",
    `import { test, it, describe } from 'node:test';
test.skip('a', () => {}); test.todo('b'); it.only('c', () => {}); describe.only('d', () => {});
test('e', {skip: true}, () => {}); test('f', {todo: true}, () => {}); test('g', {only: true}, () => {});
test('h', ctx => ctx.skip()); test('i', ctx => ctx.todo());
test('j', {skip: false, todo: false, only: false}, () => {});
`,
  );
  const scenario = JSON.parse(
    readFileSync(
      new URL("../../../tests/fixtures/behaviour/test-timing.json", import.meta.url),
      "utf8",
    ),
  ) as {
    replay: Array<{ call: { source: string } }>;
    regression: { insert: { source: string } };
  };
  assert.ok(scenario.replay[0]);
  add("behaviour-safe.test.ts", scenario.replay[0].call.source);
  add("behaviour-regression.test.ts", scenario.regression.insert.source);
  const result = spawnSync(
    process.execPath,
    [oxlint, "-c", "tooling/test-timing/oxlint.json", "-f", "json", ...files],
    { cwd: engine, encoding: "utf8" },
  );
  assert.equal(result.status, 0, result.stderr);
  const diagnostics = (
    JSON.parse(result.stdout) as {
      diagnostics: Array<{
        code: string;
        filename: string;
      }>;
    }
  ).diagnostics;
  checkDiagnostics(diagnostics);
});

function checkDiagnostics(diagnostics: Array<{ code: string; filename: string }>) {
  const codes = (file: string) =>
    diagnostics.filter((item) => basename(item.filename) === file).map((item) => item.code);
  const contains = (file: string, rule: string) =>
    assert.ok(codes(file).includes(`test-timing(${rule})`), `${file}: ${rule}`);
  contains("node-alias.test.ts", "no-skipped-node-tests");
  for (const rule of [
    "no-real-time-sleeps",
    "no-long-fixed-sleeps",
    "no-file-handoff-by-existence",
    "no-wall-clock-assertions",
  ])
    contains("imports.test.ts", rule);
  for (const file of [
    "safe.test.ts",
    "safe.process.test.ts",
    "safe.perf.test.ts",
    "behaviour-safe.test.ts",
  ])
    assert.deepEqual(codes(file), [], file);
  contains("unit-child.test.ts", "no-unit-child-processes");
  assert.equal(
    codes("variants.test.ts").filter((code) => code === "test-timing(no-skipped-node-tests)")
      .length,
    9,
  );
}

void test("exemptions suppress only matching findings and warn when invalid or stale", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "timing-exempt-"));
  cpSync(join(engine, "tooling"), join(dir, "tooling"), { recursive: true });
  cpSync(join(engine, "package.json"), join(dir, "package.json"));
  symlinkSync(join(engine, "node_modules"), join(dir, "node_modules"));
  const root = join(dir, "tooling/test-timing/exemptions");
  mkdirSync(root, { recursive: true });
  const fragments = mkdtempSync(join(root, "test-"));
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
    rmSync(fragments, { recursive: true, force: true });
  });
  const exempt = join(dir, "exempt.test.ts");
  const unmatched = join(dir, "unmatched.test.ts");
  writeFileSync(exempt, "setTimeout(() => {}, 10);\n");
  writeFileSync(unmatched, "setTimeout(() => {}, 10);\n");
  const item = {
    path: relative(dir, exempt),
    rule: "no-real-time-sleeps",
    line: 1,
    request: "EX-1",
  };
  writeFileSync(join(fragments, "valid.json"), JSON.stringify(item));
  writeFileSync(join(fragments, "stale.json"), JSON.stringify({ ...item, line: 2 }));
  writeFileSync(join(fragments, "invalid.json"), "{}");
  const result = spawnSync(
    process.execPath,
    ["tooling/test-timing/lint.ts", "exempt.test.ts", "unmatched.test.ts"],
    {
      cwd: dir,
      encoding: "utf8",
    },
  );
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stderr, /unmatched\.test\.ts:1: test-timing\(no-real-time-sleeps\)/u);
  assert.doesNotMatch(result.stderr, /exempt\.test\.ts:1/u);
  assert.match(result.stderr, /Remove stale exemption/u);
  assert.match(result.stderr, /Fix or remove invalid exemption/u);
});

void test("no-fixed-dev-shm rejects hardcoded literals outside allowlist and allows rule tests", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "timing-dev-shm-"));
  cpSync(join(engine, "tooling"), join(dir, "tooling"), { recursive: true });
  cpSync(join(engine, "package.json"), join(dir, "package.json"));
  symlinkSync(join(engine, "node_modules"), join(dir, "node_modules"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const shm = ["", "dev", "shm"].join("/");
  const write = (rel: string, content: string) => {
    const target = join(dir, rel);
    mkdirSync(join(target, ".."), { recursive: true });
    writeFileSync(target, content);
  };
  write("src/slice-router/shadow.test.ts", `const p = "${shm}/ao-none";\nvoid p;\n`);
  write(
    "src/commands/landing/forge/gh-path.process.test.ts",
    `import test from "node:test"; const p = "${shm}/gh-input-"; test("fixture", () => void p);\n`,
  );
  write("src/comment-only.test.ts", `// TMPDIR=${shm}\n/* ${shm} */\nexport const ok = 1;\n`);
  write("src/suffix-safe.test.ts", `const p = "${shm}-backup";\nvoid p;\n`);
  const allowedRun = spawnSync(
    process.execPath,
    ["tooling/test-timing/lint.ts", ...globSync("src/**/*.test.ts", { cwd: dir })],
    {
      cwd: dir,
      encoding: "utf8",
    },
  );
  assert.equal(allowedRun.status, 0, allowedRun.stderr);
  assert.doesNotMatch(allowedRun.stderr, /no-fixed-dev-shm/u);

  write("src/bad.test.ts", `const p = "${shm}/ao-leak-";\nvoid p;\n`);
  write("src/url-sibling.test.ts", `const arr = ["https://example.com", "${shm}"];\nvoid arr;\n`);
  write("src/open-comment-str.test.ts", `const a = "/*";\nconst b = "${shm}";\nvoid [a, b];\n`);
  write("src/multiline-tpl.test.ts", `const t = \`line1\n${shm}/ao-x\nline3\`;\nvoid t;\n`);
  write("src/escaped-slash.test.ts", `const e = "\\/dev\\/shm";\nvoid e;\n`);
  write("src/hex-slash.test.ts", `const h = "\\x2fdev\\x2fshm";\nvoid h;\n`);
  write(
    "src/oxlint-disable.test.ts",
    `// oxlint-disable-next-line test-timing/no-fixed-dev-shm\nconst p = "${shm}/ao-disable-1";\nvoid p;\n`,
  );
  write(
    "src/eslint-disable.test.ts",
    `// eslint-disable-next-line test-timing/no-fixed-dev-shm\nconst p = "${shm}/ao-disable-2";\nvoid p;\n`,
  );
  const badRun = spawnSync(
    process.execPath,
    ["tooling/test-timing/lint.ts", ...globSync("src/**/*.test.ts", { cwd: dir })],
    {
      cwd: dir,
      encoding: "utf8",
    },
  );
  assert.equal(badRun.status, 1, badRun.stdout + badRun.stderr);
  for (const [file, line] of [
    ["src/bad.test.ts", 1],
    ["src/url-sibling.test.ts", 1],
    ["src/open-comment-str.test.ts", 2],
    ["src/multiline-tpl.test.ts", 1],
    ["src/escaped-slash.test.ts", 1],
    ["src/hex-slash.test.ts", 1],
    ["src/oxlint-disable.test.ts", 2],
    ["src/eslint-disable.test.ts", 2],
  ] as const) {
    assert.match(
      badRun.stderr,
      new RegExp(`${file.replaceAll(".", "\\.")}:${String(line)}: error:.*no-fixed-dev-shm`, "u"),
    );
  }
  assert.match(badRun.stderr, /action:.*tmpdir\(\).*scratchRoot\(\)/u);
  assert.doesNotMatch(badRun.stderr, /shadow\.test\.ts/u);
  assert.doesNotMatch(badRun.stderr, /gh-path\.process\.test\.ts/u);
  assert.doesNotMatch(badRun.stderr, /comment-only\.test\.ts/u);
  assert.doesNotMatch(badRun.stderr, /suffix-safe\.test\.ts/u);
});
