import assert from "node:assert/strict";
import { test } from "node:test";

import { globMatch } from "./entry.ts";

// [glob, path, subtree match, no-subtree match], recorded from Python orch._glob_re(...).fullmatch.
const golden: readonly (readonly [string, string, boolean, boolean])[] = [
  ["src/**", "src/a/b.py", true, true],
  ["src/**", "src", false, false],
  ["src/**", "src/", true, true],
  ["src/**", "src/a\rb", true, true],
  ["src/**", "src/a\u2028b", true, true],
  ["**/x.py", "x.py", true, true],
  ["**/x.py", "a/b/x.py", true, true],
  ["*.py", "a/b.py", false, false],
  ["*.py", ".hidden.py", true, true],
  ["?.md", "\u{1f600}.md", true, true],
  ["src/[ab]/**", "src/a/x", true, true],
  ["src/[ab]/**", "src/c/x", false, false],
  ["src/[!ab]/x", "src/c/x", true, true],
  ["src/[!ab]/x", "src/a/x", false, false],
  ["docs/", "docs/a/b", true, true],
  ["docs/", "docs", false, false],
  ["src", "src/a", true, false],
  ["src", "srcx", false, false],
  ["SRC/**", "src/a", false, false],
  ["a[b", "a[b", true, true],
  ["a[/]b", "a[/]b", true, true],
  ["a.b", "aXb", false, false],
  ["a+b(c)", "a+b(c)", true, true],
  ["src/*.py", "src/deep/x.py", false, false],
  [".github/workflows/**", ".github/workflows/ci.yml", true, true],
  [".claude/settings*.json", ".claude/settings.local.json", true, true],
  ["src/**/x", "src/x", true, true],
  ["src/**/x", "src/a/b/x", true, true],
  ["a\tb", "a\tb", true, true],
  ["[\\d]", "5", true, true],
  ["[\\d]", "\u0665", true, true],
  ["src/*", "src/a\nb", true, true],
];

void test("matches globs like Python _glob_re", () => {
  for (const [glob, path, subtree, plain] of golden) {
    const label = JSON.stringify([glob, path]);
    assert.equal(globMatch(glob, path), subtree, label);
    assert.equal(globMatch(glob, path, false), plain, label);
  }
});

void test("keeps the Python quirk that ** does not cross a newline", () => {
  // Python compiles ** to `.*` without DOTALL. Parity keeps it; the gap is reported upstream.
  assert.equal(globMatch("src/**", "src/a\nb"), false);
  assert.equal(globMatch("x/**", "x/y\nz"), false);
  assert.equal(globMatch("src", "src/a\nb"), false);
});

void test("treats regex syntax in a glob as literal text", () => {
  assert.equal(globMatch("a$b^c|d{2}", "a$b^c|d{2}"), true);
  assert.equal(globMatch("a$b", "a"), false);
  assert.equal(globMatch("a\\b", "a\\b"), true);
  assert.equal(globMatch("x-y&z~w#v", "x-y&z~w#v"), true);
  assert.equal(globMatch("caf\u00e9/**", "caf\u00e9/x"), true);
  assert.equal(globMatch("caf\u00e9/**", "cafe\u0301/x"), false);
});

void test("throws on a character class Python cannot compile", () => {
  assert.throws(() => globMatch("src/[z-a]", "src/b"), SyntaxError);
});
