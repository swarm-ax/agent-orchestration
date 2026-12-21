// Differential tests: the Python assets loader is the reference for every input.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import fc from "fast-check";

import { loadAssets, parseYaml } from "./entry.ts";
import type { YamlValue } from "./entry.ts";

const root = new URL("../../../", import.meta.url);
const reference = String.raw`
import json, sys
sys.path.insert(0, "skills/agent-orchestration/scripts")
import orch
import orch_assets_yaml

def enc(value):
    if isinstance(value, dict):
        return {"m": [[key, enc(item)] for key, item in value.items()]}
    if isinstance(value, list):
        return {"l": [enc(item) for item in value]}
    return value

def run(call):
    try:
        return {"v": enc(call())}
    except Exception as exc:
        return {"x": type(exc).__name__}

request = json.load(sys.stdin)
texts = [run(lambda text=text: orch_assets_yaml.parse_assets_yaml(text)) for text in request["texts"]]
paths = [run(lambda path=path: orch._read_assets(path)) for path in request["paths"]]
print(json.dumps({"texts": texts, "paths": paths}))
`;

type Encoded = null | boolean | number | string | { m: [string, Encoded][] } | { l: Encoded[] };
const encode = (value: YamlValue): Encoded => {
  if (value instanceof Map) return { m: [...value].map(([key, item]) => [key, encode(item)]) };
  return Array.isArray(value) ? { l: value.map(encode) } : value;
};
const run = (call: () => YamlValue) => {
  try {
    return { v: encode(call()) };
  } catch (error) {
    return { x: error instanceof Error ? error.name : "Error" };
  }
};

function python(texts: string[], paths: string[]): { texts: unknown[]; paths: unknown[] } {
  const result = spawnSync("python3", ["-c", reference], {
    cwd: root,
    encoding: "utf8",
    env: { ...process.env, PYTHONIOENCODING: "utf-8" },
    input: JSON.stringify({ texts, paths }),
    maxBuffer: 64 * 1024 * 1024,
  });
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout) as { texts: unknown[]; paths: unknown[] };
}

// JSON round trips normalize -0 and integer-valued floats the same way on both sides.
const same = (actual: unknown, expected: unknown, label: string) => {
  assert.equal(JSON.stringify(actual), JSON.stringify(expected), label);
};

const counterexamples = [
  "",
  "\ufeff\ufeffa: 1\n",
  "a: 1\r\nb:\r\n  - x\r\n  - y\r\n",
  "a: 1\rb: 2\u2028c: 3\x85d: 4\x1ce: 5\n",
  "a:\n\tb: 1\n",
  "a: b: c\n",
  "a: [1, 2\nb: 3\n",
  "a: {x: [1, {y: 2}], 'q,r': \"s, t\"}\n",
  "a: [\n  {k: 1},\n  {k: 2}\n  ]\n",
  "a: &anchor [1]\nb: !tag {c: d}\n- dangling\n",
  "- a\n- b: 1\n  c: 2\n-   spaced: x\n",
  "%YAML 1.2\n---\nk: v # comment\n...\n",
  'k: \'unterminated\nother: "x"\n',
  "  indented: 1\nnext: 2\n",
  'unicode: café 日本 ☕\nclé: valeur\n"quoted key": 1\n',
  "n: [007, -0, 1.50, -0.0, 1e3, 99999999999999999999, 0x1F, .5]\n",
  "b: [true, false, True, yes, null, ~, '']\n",
  "a:\n  b:\n    c:\n  d: 1\ne:\n",
  "a: [x, k: v, k2:v2, 'q': w]\n",
  ":\n: value\n",
  "a: 1\na: 2\n",
  "x: {a: 1, a: 2}\n",
  "preferences:\n  models:\n    avoid:\n      - one\n      -\n      - ' '\n",
  "a: \u3000 padded \u00a0\n",
  "a: [unclosed\n  b: 1\n",
  "a: ]\nb: }\n",
  "a: {k:'x,y', j:\"#\"}\nb: [k:'p, q']\n",
  "a: \"x\\\" # y\" # z\nb: 'x'#y\nc: it's # x\n",
];

const tokens = [
  "a",
  "b",
  "k",
  ":",
  ": ",
  " ",
  "  ",
  "- ",
  "-",
  "\n",
  "\r\n",
  "\t",
  "#",
  " #",
  "'",
  '"',
  "''",
  "\\",
  "[",
  "]",
  "{",
  "}",
  ",",
  ", ",
  "&x ",
  "!t ",
  "? ",
  "1",
  "-2",
  "3.5",
  "true",
  "null",
  "~",
  "é",
  "日",
  "\u00a0",
  "\u2028",
  "---",
  "...",
];
const fuzz = fc.sample(
  fc.array(fc.constantFrom(...tokens), { maxLength: 40 }).map((parts) => parts.join("")),
  { numRuns: 600, seed: 617 },
);
const flowLine = fc.tuple(
  fc.constantFrom("", "  ", "    ", "      "),
  fc.array(fc.constantFrom("a: ", "- ", "[", "]", "{", "}", "1", ", ", "x", "'q, r'", " # c"), {
    minLength: 1,
    maxLength: 6,
  }),
);
const flowFuzz = fc.sample(
  fc
    .array(flowLine, { maxLength: 8 })
    .map((lines) => lines.map(([indent, parts]) => indent + parts.join("")).join("\n")),
  { numRuns: 1500, seed: 618 },
);

void test("parses the YAML subset exactly as the Python reference", () => {
  const files = [
    "skills/agent-orchestration/assets/assets.example.yaml",
    "skills/agent-orchestration/catalog.yaml",
  ].map((file) => readFileSync(new URL(file, root), "utf8"));
  const texts = [...counterexamples, ...files, ...fuzz, ...flowFuzz];
  const expected = python(texts, []).texts;
  texts.forEach((text, index) => {
    same(
      run(() => parseYaml(text)),
      expected[index],
      JSON.stringify(text),
    );
  });
});

void test("loads assets files with the Python tolerance for missing, empty and invalid files", () => {
  const dir = mkdtempSync(join(tmpdir(), "core-assets-"));
  try {
    const contents: [string, string | Uint8Array][] = [
      ["empty.yaml", ""],
      ["bom.yaml", "\ufeffpreferences:\n  low_threshold: 70\n"],
      ["list.yaml", "- a\n"],
      ["scalar.yaml", "plain\n"],
      ["latin1.yaml", Uint8Array.of(0x61, 0x3a, 0x20, 0xe9, 0x0a)],
      ["crlf.yaml", "a: 1\r\nb: [x,\r\n  y]\r\n"],
    ];
    for (const [name, data] of contents) writeFileSync(join(dir, name), data);
    const paths = [...contents.map(([name]) => join(dir, name)), join(dir, "missing.yaml")];
    const expected = python([], paths).paths;
    const read = (path: string) => {
      try {
        return readFileSync(path);
      } catch (error) {
        if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined;
        throw error;
      }
    };
    const errors: Record<string, string> = {
      unreadable: "_AssetsReadError",
      "not-a-mapping": "_AssetsChoiceError",
    };
    paths.forEach((path, index) => {
      const loaded = loadAssets(path, read);
      const actual = loaded.ok ? { v: encode(loaded.assets) } : { x: errors[loaded.reason] };
      same(actual, expected[index], path);
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
