import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { checkConcurrencyGuards, checkConcurrencySource } from "./guard.ts";

const engineRoot = fileURLToPath(new URL("../..", import.meta.url));

void test("flags direct readStable calls outside plan-catalog with file, line, and fix", () => {
  const bare = checkConcurrencySource(
    "src/ctx-cli-plan.ts",
    ["const a = 1;", "const base = readStable(path, readFileSync);"].join("\n"),
  );
  assert.equal(bare.length, 1);
  assert.match(bare[0] ?? "", /^engine\/src\/ctx-cli-plan\.ts:2:/u);
  assert.match(bare[0] ?? "", /readStable\(\)/u);
  assert.match(bare[0] ?? "", /readStableRetry\(\)/u);

  const multiline = checkConcurrencySource(
    "src/commands/plans/foo.ts",
    ["const x = 0;", "const base = files.readStable(", "  path,", "  readFileSync,", ");"].join(
      "\n",
    ),
  );
  assert.equal(multiline.length, 1);
  assert.match(multiline[0] ?? "", /^engine\/src\/commands\/plans\/foo\.ts:2:/u);
  assert.match(multiline[0] ?? "", /readStableRetry\(\)/u);
});

void test("flags direct statSync and lstatSync calls on Git config outside git-config-watch", () => {
  const cases: [string, string, number][] = [
    ["src/commands/review/foo.ts", 'statSync(join(root, ".git", "config"));', 1],
    ["src/commands/landing/foo.ts", 'fs.lstatSync(join(commonDir, "config"));', 1],
    ["src/commands/landing/foo.ts", 'lstatSync(join(gitDir, "config.worktree"));', 1],
    ["src/commands/landing/foo.ts", "statSync(`${root}/.git/config`);", 1],
    ["src/commands/landing/foo.ts", "lstatSync(`${gitDir}/config`);", 1],
    ["src/commands/landing/foo.ts", "statSync(`${commonDir}/config`);", 1],
    ["src/commands/landing/foo.ts", "fs.statSync(\n  resolve(repo, '.git', 'config'),\n);", 1],
    ["src/commands/landing/foo.ts", "lstatSync(path.join(gitCommonDir, 'config.worktree'));", 1],
    [
      "src/commands/landing/foo.ts",
      "const a = 1;\nstatSync(\n  `${gitDir}/config.worktree`,\n);",
      2,
    ],
  ];

  for (const [file, source, line] of cases) {
    const errors = checkConcurrencySource(file, source);
    assert.equal(errors.length, 1, `expected violation for ${file}: ${source}`);
    assert.match(errors[0] ?? "", new RegExp(`^engine/${file}:${line}:`, "u"));
    assert.match(errors[0] ?? "", /watchGitConfigSemantic/u);
    assert.match(errors[0] ?? "", /gitConfigSemantic/u);
  }
});

void test("allows safe helpers, exempt paths, test files, comments, strings, and non-git configs", () => {
  const allowed: [string, string][] = [
    ["src/ctx-cli-plan.ts", "readStableRetry(path, readFileSync);"],
    ["src/plan-catalog/files.ts", "readStable(path, readBytes);"],
    ["src/plan-catalog/catalog.ts", "readStable(path, readBytes);"],
    ["src/foo.test.ts", "readStable(path, readFileSync);"],
    ["src/foo.process.test.ts", "readStable(path, readFileSync);"],
    ["src/foo.perf.test.ts", "readStable(path, readFileSync);"],
    ["src/foo.test.ts", 'statSync(join(root, ".git", "config"));'],
    ["src/foo.process.test.ts", 'lstatSync(join(gitDir, "config.worktree"));'],
    ["src/foo.perf.test.ts", "statSync(`${commonDir}/config`);"],
    ["src/ctx-cli-plan.ts", '// readStable(x)\n/* statSync(".git/config") */'],
    ["src/ctx-cli-plan.ts", 'const msg = "readStable(x)";\nconst t = `statSync(".git/config")`;'],
    ["src/commands/review/git-config-watch.ts", 'statSync(join(commonDir, "config"));'],
    ["src/commands/review/git-config-watch.ts", 'lstatSync(join(gitDir, "config.worktree"));'],
    ["src/commands/review/foo.ts", 'lstatSync(join(root, "config", "assets.yaml"));'],
    ["src/commands/review/foo.ts", "statSync(configPath);"],
    ["src/commands/review/foo.ts", "lstatSync(dir);"],
    ["src/commands/review/foo.ts", "statSync(xdgConfigHome);"],
    ["src/commands/review/foo.ts", 'statSync(join(root, ".git"));'],
    ["src/commands/review/foo.ts", 'lstatSync(join(gitDir, "HEAD"));'],
  ];

  for (const [file, source] of allowed) {
    assert.deepEqual(
      checkConcurrencySource(file, source),
      [],
      `unexpected error for ${file}: ${source}`,
    );
  }
});

void test("checkConcurrencyGuards catches violations in temp engine while ignoring exemptions", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "concurrency-guard-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const write = (rel: string, content: string) => {
    const full = join(dir, rel);
    mkdirSync(join(full, ".."), { recursive: true });
    writeFileSync(full, content);
  };

  write("src/bad-read.ts", "readStable(path, readFileSync);\n");
  write("src/commands/review/bad-stat.ts", 'statSync(join(commonDir, "config"));\n');
  write("src/plan-catalog/files.ts", "readStable(path, readBytes);\n");
  write("src/commands/review/git-config-watch.ts", 'statSync(join(commonDir, "config"));\n');
  write("src/bad-read.test.ts", "readStable(path, readFileSync);\n");
  write("src/bad-read.process.test.ts", "readStable(path, readFileSync);\n");
  write("src/bad-read.perf.test.ts", "readStable(path, readFileSync);\n");

  const errors = checkConcurrencyGuards(dir);
  assert.equal(errors.length, 2);
  assert.match(errors[0] ?? "", /^engine\/src\/bad-read\.ts:1:/u);
  assert.match(errors[1] ?? "", /^engine\/src\/commands\/review\/bad-stat\.ts:1:/u);
});

void test("handles regex literals without opening phantom strings or breaking division", () => {
  const positives: [string, string, number][] = [
    ["src/ctx-cli-plan.ts", 'const r = /"/;\nreadStable(p, r);', 2],
    ["src/commands/review/foo.ts", 's.replace(/\'/g, "");\nstatSync(join(gitDir, "config"));', 2],
    ["src/ctx-cli-plan.ts", "const bt = /`/;\nreadStable(p);", 2],
    ["src/ctx-cli-plan.ts", 'const cc = /[//"]/;\nreadStable(p);', 2],
    ["src/ctx-cli-plan.ts", 'const esc = /a\\/*"/;\nreadStable(p);', 2],
    ["src/ctx-cli-plan.ts", "const ratio = a / b;\nconst other = c / d;\nreadStable(p);", 3],
  ];
  for (const [file, source, line] of positives) {
    const errors = checkConcurrencySource(file, source);
    assert.equal(errors.length, 1, `expected violation for ${file}: ${source}`);
    assert.match(errors[0] ?? "", new RegExp(`^engine/${file}:${line}:`, "u"));
  }

  assert.deepEqual(
    checkConcurrencySource(
      "src/ctx-cli-plan.ts",
      'const ratio = a / b;\nconst msg = "readStable(p)";\nconst ratio2 = (a + 1) / 2;',
    ),
    [],
  );
});

void test("handles trailing commas in multiline join calls without flagging subpaths", () => {
  const multiline = checkConcurrencySource(
    "src/commands/review/foo.ts",
    ["statSync(", "  join(", "    gitDir,", '    "config",', "  ),", ");"].join("\n"),
  );
  assert.equal(multiline.length, 1);
  assert.match(multiline[0] ?? "", /^engine\/src\/commands\/review\/foo\.ts:1:/u);

  const trailingComment = checkConcurrencySource(
    "src/commands/review/foo.ts",
    'statSync(join(gitDir, "config", /* trailing */));',
  );
  assert.equal(trailingComment.length, 1);
  assert.match(trailingComment[0] ?? "", /^engine\/src\/commands\/review\/foo\.ts:1:/u);

  assert.deepEqual(
    checkConcurrencySource(
      "src/commands/review/foo.ts",
      ["statSync(", "  join(", "    gitDir,", '    "config",', '    "subdir",', "  ),", ");"].join(
        "\n",
      ),
    ),
    [],
  );
});

void test("repository source files pass checkConcurrencyGuards", () => {
  assert.deepEqual(checkConcurrencyGuards(engineRoot), []);
});
