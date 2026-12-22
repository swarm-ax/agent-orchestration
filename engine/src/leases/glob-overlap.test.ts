import assert from "node:assert/strict";
import test from "node:test";

import fc from "fast-check";

import { globMatch } from "../commands/review/glob.ts";
import {
  globsMayOverlap,
  normalizeGlob,
  overlapping,
  prefixesMayOverlap,
  staticPrefix,
} from "./glob-overlap.ts";

const words = ["a", "b", "ab", "ba", "a.ts", "b.md", "c"];
const patterns = ["*", "?", "[ab]", "**", "a**b", "[!a]", "*.ts", "a*", "?b", "*b", "a?", ...words];
const shape = fc.constantFrom("plain", "dir", "bare");

const globOf = fc
  .record({
    segments: fc.array(fc.constantFrom(...patterns), { minLength: 1, maxLength: 4 }),
    shape,
  })
  .map(({ segments, shape: form }) =>
    form === "dir" ? `${segments.join("/")}/` : segments.join("/"),
  );

const pathOf = fc
  .array(fc.constantFrom(...words), { minLength: 1, maxLength: 4 })
  .map((segments) => segments.join("/"));

// Every path over a tiny alphabet up to depth 3: the oracle for "some path matches both".
const pool: string[] = [];
for (const depth of [1, 2, 3])
  for (let at = 0; at < words.length ** depth; at++) {
    const segments: string[] = [];
    for (let level = 0, rest = at; level < depth; level++, rest = Math.floor(rest / words.length))
      segments.push(words.at(rest % words.length) ?? "");
    pool.push(segments.join("/"));
  }

const common = (a: string, b: string): boolean =>
  pool.some((p) => globMatch(a, p) && globMatch(b, p));

// A glob built from a concrete path by relaxing each segment (wildcards, classes, globstar, a
// trailing slash or a prefix of the path as a bare subtree), so the path is a known witness.
const relaxed = (path: string): fc.Arbitrary<string> => {
  const segments = path.split("/");
  const relax = (word: string, how: number): string =>
    [
      word,
      "*",
      "**",
      `?${word.slice(1)}`,
      `${word.slice(0, 1)}*`,
      `*${word.slice(-1)}`,
      `[${word.slice(0, 1)}x]${word.slice(1)}`,
      `${word.slice(0, 1)}**${word.slice(-1)}`,
      `[!z]${word.slice(1)}`,
    ].at(how % 9) ?? word;
  return fc
    .record({
      hows: fc.array(fc.nat(8), { minLength: segments.length, maxLength: segments.length }),
      keep: fc.integer({ min: 1, max: segments.length }),
      dir: fc.boolean(),
    })
    .map(({ hows, keep, dir }) => {
      const glob = segments.map((word, at) => relax(word, hows.at(at) ?? 0));
      return keep < segments.length
        ? `${segments.slice(0, keep).join("/")}${dir ? "/" : ""}`
        : glob.join("/");
    });
};

const witnessed = fc
  .tuple(pathOf)
  .chain(([path]) => fc.tuple(relaxed(path), relaxed(path), fc.constant(path)));

await test("a path both globs match is never reported as disjoint (2,000 generated witnesses)", () => {
  let checked = 0;
  fc.assert(
    fc.property(witnessed, ([a, b, path]) => {
      fc.pre(globMatch(a, path) && globMatch(b, path));
      checked++;
      assert.equal(globsMayOverlap(a, b), true, `${a} and ${b} both match ${path}`);
    }),
    { numRuns: 4000, maxSkipsPerRun: 100 },
  );
  assert.ok(checked >= 2000, `only ${checked} generated cases had a common path`);
});

await test("no false negative against every path of a small alphabet", () => {
  fc.assert(
    fc.property(globOf, globOf, (a, b) => {
      if (common(a, b)) assert.equal(globsMayOverlap(a, b), true, `${a} vs ${b}`);
    }),
    { numRuns: 3000 },
  );
});

await test("overlap is symmetric", () => {
  fc.assert(
    fc.property(globOf, globOf, (a, b) => {
      assert.equal(globsMayOverlap(a, b), globsMayOverlap(b, a), `${a} vs ${b}`);
    }),
    { numRuns: 3000 },
  );
});

await test("disjoint globs are reported disjoint", () => {
  for (const [a, b] of [
    ["src/a/**", "docs/**"],
    ["src/*.ts", "src/*.md"],
    ["a/b", "a/c"],
    ["a/*/x", "a/*/y"],
    ["src/*", "src/a/b.ts"],
    ["a?", "b?"],
    ["[ab]c", "[de]c"],
    ["src/", "docs/x"],
  ] as const)
    assert.equal(globsMayOverlap(a, b), false, `${a} vs ${b}`);
});

await test("overlapping globs are reported overlapping", () => {
  for (const [a, b] of [
    ["src/**", "src/a/b.ts"],
    ["**", "x"],
    ["src/**/a*.ts", "src/**/*b.ts"],
    ["src/", "src/x/y.ts"],
    ["src", "src/x"],
    ["a**b", "ab"],
    ["[!a]/x", "b/x"],
    ["*/x", "a/x"],
  ] as const)
    assert.equal(globsMayOverlap(a, b), true, `${a} vs ${b}`);
});

await test("an invalid glob overlaps everything (fail closed)", () => {
  for (const bad of [
    "",
    "/abs",
    "../x",
    "!neg",
    "a\\b",
    "a\0b",
    "./a",
    "a//b?",
    "a/./b?",
    "?".repeat(2000),
  ]) {
    assert.equal(normalizeGlob(bad), undefined, bad);
    assert.equal(globsMayOverlap(bad, "src/x"), true, bad);
  }
  assert.equal(normalizeGlob("src/a/"), "src/a/");
});

await test("the static prefix prunes a lookup without losing an overlap", () => {
  assert.deepEqual(staticPrefix("src/a/*.ts"), ["src", "a"]);
  assert.deepEqual(staticPrefix("**/x"), []);
  assert.equal(prefixesMayOverlap(["src"], ["src", "a"]), true);
  assert.equal(prefixesMayOverlap(["src"], ["docs"]), false);
  fc.assert(
    fc.property(globOf, fc.array(globOf, { maxLength: 8 }), (glob, others) => {
      assert.deepEqual(
        overlapping(glob, others),
        others.filter((other) => globsMayOverlap(glob, other)),
      );
    }),
    { numRuns: 1000 },
  );
});

await test("a lookup among 1,000 leases stays cheap", () => {
  const leases = Array.from({ length: 1000 }, (_, at) => `pkg${at % 50}/src/mod${at}/**`);
  const started = performance.now();
  for (let round = 0; round < 20; round++) overlapping("pkg7/src/**/x.ts", leases);
  assert.ok((performance.now() - started) / 20 < 50);
});

await test("code points, not UTF-16 units, are the unit of `?`", () => {
  assert.equal(globsMayOverlap("\u{1F600}", "?"), true);
  assert.equal(globsMayOverlap("\u{1F600}x", "?x"), true);
  assert.equal(globsMayOverlap("\u{1F600}", "??"), false);
});

await test("a glob with a segment that globMatch reads literally is not rewritten", () => {
  assert.equal(globMatch("a//b?", "a//bc"), true);
  assert.equal(globsMayOverlap("a//b?", "a/*/b?"), true);
  assert.equal(globsMayOverlap("a/./b?", "a/?/b?"), true);
});

await test("a long glob neither overflows the stack nor takes long", () => {
  const long = "?".repeat(20_000);
  assert.equal(globsMayOverlap(long, long), true);
  const chain = Array.from({ length: 120 }, () => "*a*a*a*").join("/");
  const other = Array.from({ length: 120 }, () => "bb").join("/");
  assert.equal(globsMayOverlap(chain, other), false);
  assert.equal(globsMayOverlap("?".repeat(1000), "?".repeat(1001)), false);
});
