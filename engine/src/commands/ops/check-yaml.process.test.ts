// Differential parity of the YAML shapes a hand-written assets file uses: whatever `mapping`
// accepts must be what Python's reader builds, with no diagnostic, and `check` must answer as
// Python does or defer.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import type { YamlValue } from "../../core/yaml.ts";
import { mapping } from "./check-yaml.ts";
import { runOpsCommand } from "./entry.ts";

const scripts = new URL("../../../../skills/agent-orchestration/scripts", import.meta.url).pathname;

const PARSE = `
import json, sys
sys.path.insert(0, sys.argv[1])
from orch_assets_yaml import parse_assets_yaml
def shape(v):
    if isinstance(v, dict): return ["map", [[k, shape(c)] for k, c in v.items()]]
    if isinstance(v, list): return ["list", [shape(c) for c in v]]
    if isinstance(v, float) and v.is_integer(): return ["integral float", repr(v)]
    return v
out = []
for text in json.load(sys.stdin):
    found = []
    # Universal newlines, as Python's text mode reads the file.
    value = parse_assets_yaml(text.replace("\\r\\n", "\\n").replace("\\r", "\\n"), diagnostics=found)
    out.append([shape(value), len(found)])
print(json.dumps(out))
`;

const CHECK = `
import contextlib, io, json, sys
sys.path.insert(0, sys.argv[1])
import orch
out = []
for path in json.load(sys.stdin):
    sys.argv = ["orch.py", "check", "--assets", path]
    text, errors = io.StringIO(), io.StringIO()
    with contextlib.redirect_stdout(text), contextlib.redirect_stderr(errors):
        try:
            code = orch.main()
        except SystemExit as exit:
            code = exit.code
        except Exception as error:
            code = type(error).__name__
    out.append([code or 0, text.getvalue(), errors.getvalue()])
print(json.dumps(out))
`;

function python(program: string, input: string[], home: string): unknown[] {
  const run = spawnSync("python3", ["-I", "-c", program, scripts], {
    cwd: home,
    env: { HOME: home, PATH: process.env.PATH ?? "/usr/bin:/bin" },
    input: JSON.stringify(input),
    encoding: "utf8",
    maxBuffer: 1 << 26,
    timeout: 120_000,
  });
  assert.equal(run.status, 0, run.stderr);
  return JSON.parse(run.stdout) as unknown[];
}

function shape(value: YamlValue): unknown {
  if (value instanceof Map) return ["map", [...value].map(([key, item]) => [key, shape(item)])];
  if (Array.isArray(value)) return ["list", value.map(shape)];
  // `-0` is an integer to Python; no rule or line tells the two zeros apart.
  return value === 0 ? 0 : value;
}

/** The four shapes measured on a real host, with invented names. */
const SHAPES = [
  'preferences:\n  "model-id-1": value\n  "model-2.5": {a: 1}\n',
  "key: [word, one — two, word]\nother: señal de vida\n",
  'key: {"a-9-a": 2026-01-01T10:00:00-05:00, "b.c": 2026-01-02T10:00:00.123456+00:00}\n',
  "thread: mcp-launch-33a0b501-2321-1453e7-5e2-20251001\nlist: [t3-1e5, a-1.0, v-123456789012345]\n",
];

const SEEDS = [
  ...SHAPES,
  "'a': 1\na.b:\n  \"c\": x\n  d: [y]\n",
  '"a":\n  - "b"\n  - c: "d: e"\n    "f": g # "h": i\n',
  'k: {"a": {"b": [1, -2.5, "x, y"]}, c: \'d\'}\n',
  "k: [\"a\": 1, b: 2, 'c']\n",
  "- kind: resume\n  \"ref\": 'PR #1'\n",
];

const PIECES = [
  ..."\"'\\:,[]{}-?&!*|>%@#.=+_ ~ae019".split(""),
  "  ",
  "- ",
  ": ",
  "\n",
  "\n  ",
  "\r",
  "\t",
  "\x1f",
  "\x7f",
  "\x00",
  "\x85",
  "\u00a0",
  "\u2028",
  "\u2029",
  "\u3000",
  "\ufeff",
  "\u200b",
  "—",
  "é",
  "١",
  "１",
  "²",
  "Ⅻ",
  "🚀",
  '"a"',
  "'a'",
  "a: ",
  '"a": ',
  "&x ",
  "*x",
  "!t ",
  "? ",
  "---",
  "1.0",
  "99999999999999.001",
];

/** Every seed with seeded insertions, deletions and repeats of a line. */
function variants(count: number, seeds = SEEDS): string[] {
  let state = 7;
  const below = (limit: number): number => {
    state = (Math.imul(state, 1_103_515_245) + 12_345) >>> 0;
    return (state >>> 8) % limit;
  };
  const texts = [...seeds];
  while (texts.length < count) {
    let text = seeds[below(seeds.length)] ?? "";
    for (let edits = 1 + below(3); edits > 0; edits--) {
      const at = below(text.length + 1);
      const kind = below(8);
      const lines = text.split("\n");
      const line = lines[below(lines.length)] ?? "";
      if (kind === 0) text = text.slice(0, at) + text.slice(at + 1 + below(3));
      else if (kind === 1) text = `${text}${line.replaceAll('"', below(2) === 0 ? "" : "'")}\n`;
      else text = text.slice(0, at) + (PIECES[below(PIECES.length)] ?? "") + text.slice(at);
    }
    texts.push(text);
  }
  return texts;
}

await test("what `mapping` accepts is what Python reads, without a diagnostic", () => {
  const dir = mkdtempSync(join(tmpdir(), "check-yaml-"));
  try {
    const path = join(dir, "a.yaml");
    const accepted: [string, unknown][] = [];
    for (const text of variants(12_000)) {
      writeFileSync(path, text);
      try {
        const port = shape(mapping(path, "absent", 1 << 20));
        // Read back: a lone surrogate half is replaced on the way to the file.
        accepted.push([readFileSync(path, "utf8"), port]);
      } catch {
        // A defer: Python answers.
      }
    }
    for (const text of SHAPES)
      assert.ok(
        accepted.some(([found]) => found === text),
        text,
      );
    assert.ok(accepted.length > 1000, String(accepted.length));
    const texts = accepted.map(([text]) => text);
    const answers = python(PARSE, texts, dir) as [unknown, number][];
    for (const [at, [text, port]] of accepted.entries())
      assert.deepEqual([port, 0], answers[at], JSON.stringify(text));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

await test("Unicode repository aliases accepted by mapping match Python", () => {
  const dir = mkdtempSync(join(tmpdir(), "check-alias-yaml-"));
  try {
    const path = join(dir, "a.yaml");
    const seeds = [
      'preferences:\n  ledger:\n    repo_aliases: {"huerto-añejo": orchard, old: orchard}\n',
      'preferences:\n  ledger:\n    repo_aliases: {"é": orchard, é: other}\n',
      'preferences:\n  ledger:\n    repo_aliases: {"é": orchard, "é": other}\n',
    ];
    seeds.push(...variants(12_000, seeds));
    const accepted: [string, unknown][] = [];
    for (const text of seeds) {
      writeFileSync(path, text);
      try {
        accepted.push([readFileSync(path, "utf8"), shape(mapping(path, "absent", 1 << 20, true))]);
      } catch {
        // A defer leaves the input to Python.
      }
    }
    assert.ok(accepted.some(([text]) => text === seeds[0]));
    const answers = python(
      PARSE,
      accepted.map(([text]) => text),
      dir,
    ) as [unknown, number][];
    for (const [at, [text, port]] of accepted.entries())
      assert.deepEqual([port, 0], answers[at], JSON.stringify(text));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

await test("what `mapping` refuses", () => {
  const dir = mkdtempSync(join(tmpdir(), "check-yaml-"));
  try {
    const path = join(dir, "a.yaml");
    for (const text of [
      '"a": 1\na: 2\n',
      "k: {\"a\": 1, 'a': 2}\n",
      'k: {a: 1, "a": 2}\n',
      '"a b": 1\n',
      '"a\\"b": 1\n',
      "'a''b': 1\n",
      '"é": 1\n',
      "é: 1\n",
      '- "a": 1\n',
      '- "a" b\n',
      "- é: {a: 1, a: 2}\n",
      'k: [x, "y]\n',
      "k: [١]\n",
      "k: a\u00a0b\n",
      "k: a\u200bb\n",
      "k: a\x1fb\n",
      "k: 1.0\n",
      "k: {a: 1.0}\n",
      "k: [99999999999999.001]\n",
      "k: -00000000000000\n",
      "k: &x v\n",
      "k: [!t v]\n",
    ]) {
      writeFileSync(path, text);
      assert.throws(() => mapping(path, "absent", 1 << 20), JSON.stringify(text));
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

const stamp = (value: string): string =>
  `followups:\n  - {kind: resume, ref: a, needs: any, recorded_at: '${value}'}\n`;
const group = (body: string): string => `providers:\n  - id: a\n    groups:\n      - ${body}\n`;

/** `true` where the port must answer; every other text answers as Python or defers. */
const CHECKS: [string, boolean][] = [
  ['preferences:\n  "report_acks": true\n  "ledger":\n    repo_aliases: {"old.1": "new"}\n', true],
  [group('{name: q, "models": [model-a, one — two]}'), true],
  [
    group(
      '{name: q, exhausted_models: {"a-9-a": 2026-01-01T10:00:00-05:00, "b": 2027-01-01T10:00:00+00:00}}',
    ),
    true,
  ],
  ["providers:\n  - id: a\n    plan: team-4-5e2-20251001\n    status_note: señal — ok\n", true],
  [stamp("2026-12-01T10:00:00.123+00:00"), true],
  [stamp("2026-12-01T10:00:00.123456Z"), true],
  [stamp("2026-12-01T10:00:00.1+00:00"), false],
  [stamp("2026-12-01T10:00:00.12345+00:00"), false],
  [stamp("2026-12-01T10:00:00.١23+00:00"), false],
  [stamp("2026-12-01T10:00:00+0١:00"), false],
  ["providers:\n  - id: é\n", false],
  ["providers:\n  - id: a\n    aliases: [é]\n", false],
  ["providers:\n  - id: a\n    policy: nörmal\n", false],
  [group("{name: é, models: [ß]}"), false],
  [group("{name: q, models: [ｍｏｄｅｌ]}"), false],
  [group("{name: q, models: [İ]}\n      - {name: r, models: [i̇]}"), false],
  [group('{name: q, exhausted_models: {"a": 2026-01-01T10:00:00.1-05:00}}'), false],
  ["followups:\n  - {kind: resume, ref: ñ, needs: ñ}\n", false],
  ["preferences:\n  board:\n    language: es—\n", false],
  ['preferences:\n  "board":\n    state_prefixes: {done: [hecho —]}\n', false],
];

await test("`check` on these shapes answers as Python or defers", () => {
  const dir = mkdtempSync(join(tmpdir(), "check-yaml-"));
  try {
    const paths = CHECKS.map(([body], at) => {
      const path = join(dir, `${at}.yaml`);
      writeFileSync(path, body);
      return path;
    });
    const answers = python(CHECK, paths, dir) as [number, string, string][];
    const env = { HOME: dir, PATH: process.env.PATH ?? "/usr/bin:/bin" };
    for (const [at, [body, handled]] of CHECKS.entries()) {
      const path = paths[at] ?? "";
      const port = runOpsCommand("check", ["--assets", path], { cwd: dir, env });
      if (!handled && port.status === "defer") continue;
      const [exitCode, stdout, stderr] = answers[at] ?? [-1, "", ""];
      assert.deepEqual(port, { status: "handled", exitCode, stdout, stderr }, body);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
