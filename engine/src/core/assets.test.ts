import assert from "node:assert/strict";
import { test } from "node:test";

import {
  ASSETS_ENV,
  assetsPath,
  loadAssets,
  parseAssets,
  parseYaml,
  preference,
  preferenceBoolean,
  preferenceInt,
  preferenceNumber,
  preferenceString,
  preferenceStrings,
} from "./entry.ts";
import type { YamlMap } from "./entry.ts";

const bytes = (text: string) => new TextEncoder().encode(text);
const mapping = (text: string): YamlMap => {
  const loaded = parseAssets(text, "assets.yaml");
  assert.ok(loaded.ok);
  return loaded.assets;
};

void test("resolves the assets path from a non-empty override, else the home default", () => {
  assert.equal(assetsPath({ [ASSETS_ENV]: "/tmp/a.yaml" }, "/home/u"), "/tmp/a.yaml");
  assert.equal(
    assetsPath({ [ASSETS_ENV]: "" }, "/home/u/"),
    "/home/u/.config/agent-orchestration/assets.yaml",
  );
  assert.equal(assetsPath({}, "/"), "/.config/agent-orchestration/assets.yaml");
});

void test("tolerates missing and empty files and rejects unreadable or non-mapping ones", () => {
  assert.deepEqual(
    loadAssets("missing.yaml", () => undefined),
    { ok: true, assets: new Map() },
  );
  for (const text of ["", "\n# only a comment\n", "---\n...\n", "null\n", "\ufeff"]) {
    assert.deepEqual(
      loadAssets("a.yaml", () => bytes(text)),
      { ok: true, assets: new Map() },
    );
  }
  const unreadable = loadAssets("a.yaml", () => {
    throw new Error("EACCES");
  });
  assert.equal(unreadable.ok ? "" : unreadable.reason, "unreadable");
  const invalidUtf8 = loadAssets("a.yaml", () => Uint8Array.of(0x61, 0x3a, 0x20, 0xff));
  assert.equal(invalidUtf8.ok ? "" : invalidUtf8.reason, "unreadable");
  for (const text of ["- a\n- b\n", "plain\n", "[1, 2]\n"]) {
    assert.deepEqual(parseAssets(text, "a.yaml"), {
      ok: false,
      reason: "not-a-mapping",
      message: "a.yaml: expected a top-level mapping",
    });
  }
});

void test("keeps mapping keys such as __proto__ as data", () => {
  const assets = mapping("__proto__: 1\nconstructor: {a: 2}\n");
  assert.deepEqual([...assets.keys()], ["__proto__", "constructor"]);
  assert.ok(Object.getPrototypeOf({}) === Object.prototype);
});

void test("an integer preference outside Python's bounds takes the fallback", () => {
  const read = (value: string): number =>
    preferenceInt(mapping(`preferences: {select: {n: ${value}}}\n`), "select.n", 1, 24);
  assert.deepEqual(
    ["1", "2147483647", "2147483648", "0", "-1", "null"].map(read),
    [1, 2147483647, 24, 24, 24, 24],
  );
});

void test("reads typed preferences with fallbacks for absent or mistyped values", () => {
  const assets = mapping(
    [
      "preferences:",
      "  low_threshold: 70",
      "  owner_language: es",
      "  surface:",
      "    delegate_high_risk: true",
      "  models:",
      "    avoid: [a, '', 3, '  ', b]",
      "  daemon:",
      "    mode:",
      "",
    ].join("\r\n"),
  );
  assert.equal(preferenceNumber(assets, "low_threshold", 85), 70);
  assert.equal(preferenceNumber(assets, "owner_language", 85), 85);
  assert.equal(preferenceString(assets, "owner_language", "en"), "es");
  assert.equal(preferenceBoolean(assets, "surface.delegate_high_risk", false), true);
  assert.deepEqual(preferenceStrings(assets, "models.avoid", []), ["a", "b"]);
  assert.deepEqual(preferenceStrings(assets, "low_threshold", ["x"]), ["x"]);
  assert.equal(preference(assets, "daemon.mode"), null);
  assert.equal(preference(assets, "daemon.mode.deeper"), undefined);
  assert.equal(preference(assets, "absent.key"), undefined);
  assert.equal(preference(new Map([["preferences", "scalar"]]), "a"), undefined);
});

void test("parses flow collections, quotes, comments and continuation lines", () => {
  const parsed = parseYaml(
    [
      "a: 'it''s # not a comment'  # comment",
      'b: "x: y"',
      "c: [1, -2.5, true, null, ~, {k: v}, k2: v2]",
      "d: [",
      "  one,",
      "  two",
      "  ]",
      "e:",
      "  - name: x",
      "    tags: [t]",
      "  - plain",
      "f: café ☕",
    ].join("\n"),
  );
  assert.deepEqual(
    parsed,
    new Map<string, unknown>([
      ["a", "it''s # not a comment"],
      ["b", "x: y"],
      ["c", [1, -2.5, true, null, null, new Map([["k", "v"]]), new Map([["k2", "v2"]])]],
      ["d", ["one", "two"]],
      [
        "e",
        [
          new Map<string, unknown>([
            ["name", "x"],
            ["tags", ["t"]],
          ]),
          "plain",
        ],
      ],
      ["f", "café ☕"],
    ]),
  );
});
