import assert from "node:assert/strict";
import { test } from "node:test";

import { parseNumstat, scopeReport, untrackedLines } from "./entry.ts";
import type { ScopeReportInput } from "./entry.ts";

const MB = "0123456789abcdef0123456789abcdef01234567";
const report = (changed: Record<string, number>, options: Partial<ScopeReportInput> = {}) =>
  scopeReport({
    base: "main",
    mergeBase: MB,
    head: "HEAD",
    expect: [],
    full: true,
    changed: new Map(Object.entries(changed)),
    ...options,
  });
function fields(lines: readonly string[]): Record<string, string | undefined> {
  const out: Record<string, string | undefined> = {};
  for (const line of lines)
    out[line.slice(0, line.indexOf(": "))] = line.slice(line.indexOf(": ") + 2);
  return out;
}

void test("reads numstat records, renames and binary files", () => {
  const text =
    "1\t1\tsrc/app.py\x002\t0\t\0src/old.py\0src/new.py\0-\t-\timg.png\x000\t0\t\0a\0b\0";
  assert.deepEqual(
    [...parseNumstat(text)],
    [
      ["src/app.py", 2],
      ["src/new.py", 2],
      ["img.png", 0],
      ["b", 0],
    ],
  );
  assert.deepEqual([...parseNumstat("")], []);
});

void test("counts untracked lines like Python and treats NUL as binary", () => {
  const bytes = (text: string) => new TextEncoder().encode(text);
  assert.equal(untrackedLines(bytes("")), 0);
  assert.equal(untrackedLines(bytes("x\ny\nz")), 3);
  assert.equal(untrackedLines(bytes("a\n")), 1);
  assert.equal(untrackedLines(bytes("a\r\nb\r\n")), 2);
  assert.equal(untrackedLines(Uint8Array.of(0x89, 0x50, 0, 0x0a, 0x0a)), 0);
});

void test("a clean diff within budget is ok", () => {
  const lines = report(
    { "src/app.py": 1, "src/new.py": 3 },
    { maxFiles: 3, maxLines: 10, expect: ["src/**"] },
  );
  const f = fields(lines);
  assert.deepEqual(
    [f.base, f.files, f.lines],
    ["0123456 (merge-base of main and HEAD)", "2/3", "4/10"],
  );
  assert.deepEqual(
    [f["manifests/lockfiles"], f["outside --expect"], f.stray],
    ["none", "none", "none"],
  );
  assert.equal(lines.at(-1), "action: ok");
});

void test("lists and trims manifests and lockfiles", () => {
  const manifests = [
    "package.json",
    "web/bun.lock",
    "bun.lockb",
    "requirements-dev.txt",
    "go.sum",
    "Gemfile.lock",
    "composer.json",
    "Cargo.toml",
  ];
  const lines = report(Object.fromEntries([...manifests, "src/ok.py"].map((path) => [path, 1])));
  const sorted =
    "Cargo.toml, Gemfile.lock, bun.lockb, composer.json, go.sum, package.json, requirements-dev.txt, web/bun.lock";
  assert.equal(fields(lines)["manifests/lockfiles"], sorted);
  assert.equal(lines.at(-1), `action: trim: ask the implementer to justify or drop: ${sorted}`);
});

void test("flags files outside --expect, with bare paths meaning that file or directory", () => {
  const changed = { "src/app.py": 1, "src/deep/x.py": 1, "docs/readme.md": 1, "top.py": 1 };
  let lines = report(changed, { expect: ["src/*.py", "docs/"] });
  assert.equal(fields(lines)["outside --expect"], "src/deep/x.py, top.py");
  assert.equal(
    lines.at(-1),
    "action: trim: ask the implementer to justify or drop: src/deep/x.py, top.py",
  );
  lines = report(changed, { expect: ["src/**", "docs/**", "*.py"] });
  assert.deepEqual([fields(lines)["outside --expect"], lines.at(-1)], ["none", "action: ok"]);
  lines = report(
    { "src/deep/x.py": 1, "README.md": 1, "srcother/y.py": 1 },
    { expect: ["src", "README.md"] },
  );
  assert.equal(fields(lines)["outside --expect"], "srcother/y.py");
  assert.equal(fields(report(changed))["outside --expect"], undefined);
});

void test("flags stray files and scratch directories", () => {
  const strays = [
    "a.orig",
    "b.rej",
    "run.log",
    ".DS_Store",
    "c.tmp",
    "scratch/n.py",
    "pkg/tmp/m.py",
    "d.bak",
  ];
  const lines = report(
    Object.fromEntries([...strays, "src/keep.py", "tmp"].map((path) => [path, 1])),
  );
  assert.equal(
    fields(lines).stray,
    ".DS_Store, a.orig, b.rej, c.tmp, d.bak, pkg/tmp/m.py, run.log, scratch/n.py",
  );
  assert.equal(
    lines
      .at(-1)
      ?.startsWith("action: trim: ask the implementer to justify or drop: .DS_Store, a.orig"),
    true,
  );
  assert.ok(!(lines.at(-1) ?? "").includes("keep.py"));
});

void test("names the largest files when only the budget is exceeded", () => {
  const lines = report(
    { "src/small.py": 1, "src/big.py": 50, "src/mid.py": 5 },
    { maxFiles: 2, maxLines: 40 },
  );
  assert.deepEqual([fields(lines).files, fields(lines).lines], ["3/2", "56/40"]);
  assert.equal(
    lines.at(-1),
    "action: trim: ask the implementer to justify or drop: src/big.py, src/mid.py, src/small.py; " +
      "over budget: files 3>2, lines 56>40",
  );
  const tied = report({ b: 2, a: 2, c: 9, d: 1, e: 1, f: 1 }, { maxLines: 1, full: false });
  assert.deepEqual(tied, [
    "action: trim: ask the implementer to justify or drop: c (largest), a (largest), b (largest), d (largest), e (largest); over budget: lines 16>1",
  ]);
});

void test("compact output labels each flagged file and caps the list", () => {
  const changed: Record<string, number> = {
    "package.json": 1,
    "x.orig": 1,
    "src/ok.py": 1,
    "other/a.py": 1,
  };
  let lines = report(changed, { expect: ["src/**"], full: false });
  assert.equal(lines.length, 1);
  assert.equal(
    lines[0],
    "action: trim: ask the implementer to justify or drop: other/a.py (outside), package.json (manifest, outside), x.orig (outside, stray)",
  );
  for (let index = 0; index < 8; index++) changed[`other/f${index}.py`] = 1;
  lines = report(changed, { expect: ["src/**"], full: false });
  assert.equal(lines[0]?.endsWith("\u2026 6 more (rerun with --full)"), true, lines[0]);
  assert.equal(
    report(changed, { expect: ["src/**"] })
      .at(-1)
      ?.includes("more (rerun"),
    false,
  );
});

void test("sorts paths by code point like Python sorted()", () => {
  const lines = report({ "\uff01.orig": 1, "\u{1f600}.orig": 1, "B.orig": 1, "a.orig": 1 });
  assert.equal(fields(lines).stray, "B.orig, a.orig, \uff01.orig, \u{1f600}.orig");
});
