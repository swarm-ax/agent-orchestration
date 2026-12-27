import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";

import { guardDefer } from "../../../tooling/parity/write-guard.ts";
import { runPolicy, runSeverity } from "./entry.ts";

// Ordinary inputs that `policy` and `severity` must answer without Python, and as it does. The
// engine answered every row before `policy --check` was ported, except those named "gain:".
const root = new URL("../../../../", import.meta.url).pathname;
const orch = join(root, "skills/agent-orchestration/scripts/orch.py");

type Vars = Record<string, string>;
type Row = {
  assets?: string;
  /** Files below the repository, `.agents/orchestration.md` included. */
  files?: Record<string, string>;
  catalog?: string;
  vars?: Vars;
  /** The working directory below the sandbox, and links to make there first. */
  cwd?: string;
  links?: Record<string, string>;
  dir?: string;
};
const policy = (text: string, more: Record<string, string> = {}): Record<string, string> => ({
  ".agents/orchestration.md": text,
  ...more,
});
const FIELD = policy("- Implement: Run tests\n");

const ASSETS: Record<string, string | undefined> = {
  "no file": undefined,
  "an empty file": "",
  "a blank line": "\n",
  "{}": "{}",
  "{} and a line end": "{}\n",
  "{ }": "{ }\n",
  "{} and spaces": "{}  \n",
  "{} and a comment": "{} # none\n",
  "{} after a comment line": "# none\n{}\n",
  "{} before a comment line": "{}\n# none\n",
  "{} after ---": "---\n{}\n",
  "{} before ---": "{}\n---\n",
  "{} in a whole document": "---\n{}\n...\n",
  "{} between blank lines": "\n\n{}\n\n",
  "{} indented": "  {}\n",
  "{} on two lines": "{\n  }\n",
  null: "null",
  "null and a line end": "null\n",
  "~": "~\n",
  "a comment only": "# none",
  "comments and blank lines only": "# a\n\n  # b\n",
  "--- only": "---\n",
  "--- and a comment": "---\n# none\n",
  "a key after ---": "---\nfoo: bar\n",
  "a YAML directive": "%YAML 1.2\n---\nversion: 1\n",
  "one key": "version: 1\n",
  "one key without a line end": "version: 1",
  "a key without a value": "providers:\n",
  "null values": "a: null\nb: ~\nc:\nd: 1\n",
  "a root flow map": "{version: 1, providers: []}\n",
  "a root flow map with a list of maps": "{providers: [{id: a}, {id: b}]}\n",
  "a root flow map over lines": "{\n  version: 1,\n  providers: [{id: a}]\n  }\n",
  JSON: '{"version": 1, "note": "x"}\n',
  "JSON over lines":
    '{\n  "version": 1,\n  "providers": [\n    {"id": "a"},\n    {\n      "id": "b"\n    }\n  ]\n }\n',
  "a block list of maps": "providers:\n  - id: a\n    status: ok\n  - id: b\n",
  "a block list at its key's indent": "providers:\n- id: a\n- id: b\n",
  "a block list of flow maps": "providers:\n  - {id: a}\n  - {id: b}\n",
  "a flow list over lines": "providers: [\n  {id: a},\n  {id: b}\n]\n",
  "a flow list over lines, closed below": "providers:\n  [\n    {id: a},\n    {id: b}\n  ]\n",
  "a flow map over lines": "limits: {\n  a: 1,\n  b: {c: 2}\n  }\n",
  "a flow map on its own line": "limits:\n  {a: 1}\n",
  "lists of words": "a: [x, y]\nb:\n  - x\n  - y\nc: []\n",
  "an empty item in a flow list": "foo: [a,, b]\n",
  "an empty first item in a flow list": "foo: [,a]\n",
  "a stray bracket after a flow list": "foo: [a, b]]\n",
  "lists of lists": "a: [[x], [y, z]]\nb:\n  - [x]\n",
  "comments and blank lines": "# a\nversion: 1 # b\n\n# c\nproviders:\n  # d\n\n  - id: a # e\n",
  "quoted strings": `a: "x: y"\nb: 'it''s'\nc: "# no"\nd: 'C:\\x'\ne: ""\n`,
  "quoted keys": `"version": 1\n'note': x\n"a b": 2\n`,
  "a space before the colon": "version : 1\n",
  "numbers and booleans": "a: 1\nb: 2.5\nc: -3\nd: true\ne: 1e3\nf: 0x10\n",
  "times and URLs": "at: 2026-01-02T03:04:05+00:00\nurl: https://example.com/a?b=c#d\n",
  "deep nesting": "a:\n    b:\n        c:\n            d: 1\n    e: 2\n",
  "an indented root": "  a: 1\n  b: 2\n",
  "a text over lines": "note: a\n  b c\nversion: 1\n",
  "a block scalar": "note: |\n  one\n  {two}\nversion: 1\n",
  "a folded scalar": "note: >\n  one\n  two: x\n",
  "an anchor and an alias": "a: &x {b: 1}\nc: *x\nd: &y\n  e: 1\n",
  "a tag": "a: !t b\nc: !u {d: 1}\n",
  "a repeated key": "note: a\nnote: b\n",
  "dotted keys": "a.b: 1\nc: {d.e: 2}\n",
  "letters and symbols": 'note: "é ñ → … — “x”"\n# Ω 日本 🚀\n',
  "preferences in a flow map": "preferences: {}\n",
  "ordinary preferences":
    "preferences:\n  language: en\n  models: {avoid: [m]}\n  review:\n    cross_family_high_risk: true\n",
  "ordinary preferences over flow lines": "preferences: {\n  tick: {interval_minutes: 5}\n  }\n",
  "preferences in an own-line flow map": "preferences:\n  {language: en}\n",
  "preferences beside a repeated key": "preferences: {language: en}\nnote: a\nnote: b\n",
  "preferences beside an own-line flow map": "preferences:\n  language: en\nlimits:\n  {a: 1}\n",
  "retro in a note": 'followups:\n  - {kind: x, note: "retro: later"}\n  - note: harnesses\n',
  "retro in a comment": "version: 1 # retro and harnesses\n# preference\n",
  "a whole file":
    'version: 1\nupdated: 2026-01-02T03:04:05+00:00\npreferences:\n  tick: {interval_minutes: 10}\nproviders:\n  - id: a\n    status: ok\n    aliases: {t3: [b]}\n    groups:\n      - {name: main, models: [m-1], used_percent: 10}\nfollowups:\n  - kind: resume\n    note: "x: y"\n',
  "gain: preferences without a value": "preferences:\n",
  "gain: retro preferences": "preferences: {retro: {default_lane: direct}}\n",
  "gain: harnesses": "harnesses: {codex: {preferences: {language: en}}}\n",
};

const POLICIES: Record<string, Record<string, string>> = {
  "no policy": {},
  "an empty policy": policy(""),
  "a policy without fields": policy("# Orchestration\n\nJust prose.\n"),
  "one field": FIELD,
  "one field without a line end": policy("- Implement: Run tests"),
  "a field over lines": policy("- Implement: Run\n  the tests\n- Land: make land\n"),
  "headings, prose and fields": policy("# T\n\nProse.\n\n## A\n\n- Implement: a\n\n- Land: `b`\n"),
  "code and symbols": policy("- Implement: `a | b` → “c” … é\n- Land: **x** — y\n"),
  "a long value": policy(`- Implement: ${"word ".repeat(80)}\n`),
  "typed fields": policy(
    '- Merge-queue: on\n- Publish-mode: ready+hold\n- High risk: src/**; class:release publishing\n- Review-options: {"followup_target": "issue"}\n- Retro: {"max_groups_per_day": 8}\n',
  ),
  "an unknown field": policy("- Zzz: a\n- Implement: b\n"),
  "an invalid choice": policy("- Rebalance: never\n- Implement: b\n"),
  "a repeated field": policy("- Implement: a\n- Implement: b\n"),
  "a fence": policy("- Implement: a\n\n```\n- Land: b\n```\n"),
  "a section of AGENTS.md": { "AGENTS.md": "# A\n\n## Orchestration\n- Implement: a\n\n## B\n" },
  "AGENTS.md without the section": { "AGENTS.md": "# A\n\nText.\n" },
  "a section beside the policy": { ...FIELD, "AGENTS.md": "## Orchestration\n- Land: b\n" },
  "gain: a link": policy("- Implement: [a](../docs/a.md)\n", { "docs/a.md": "" }),
};
const LOCALES: Vars[] = [
  {},
  { LANG: "C" },
  { LC_ALL: "C" },
  { LC_ALL: "POSIX" },
  { LANG: "en_US.UTF-8" },
  { LC_ALL: "C.UTF-8" },
  { LANG: "C", PYTHONUTF8: "1" },
  { LC_ALL: "en_US.utf8", PYTHONIOENCODING: "utf-8" },
];

const ROWS: [name: string, argv: string[], row: Row][] = [];
const CHECK = ["policy", "--check"];
for (const [name, assets] of Object.entries(ASSETS)) {
  const row: Row = { files: FIELD, ...(assets !== undefined && { assets }) };
  ROWS.push([`${name}, policy --check`, CHECK, row]);
  // These preferences and harnesses were only Python's for `policy --check`.
  ROWS.push([`${name.replace("gain: ", "")}, severity`, ["severity"], row]);
}
for (const [name, files] of Object.entries(POLICIES)) {
  ROWS.push([`${name}, --check`, CHECK, { files }]);
  ROWS.push([`${name}, --check --full, {}`, [...CHECK, "--full"], { files, assets: "{}\n" }]);
  ROWS.push([`${name.replace("gain: ", "")}, no --check`, ["policy"], { files }]);
}
for (const vars of LOCALES)
  for (const [argv, files, assets] of [
    [CHECK, POLICIES["code and symbols"], "{}\n"],
    [["policy"], {}, "# none\n"],
    [["severity"], {}, "{}\n"],
  ] as const)
    ROWS.push([
      `${argv.join(" ")} under ${JSON.stringify(vars)}`,
      [...argv],
      { files: { ...files }, assets, vars },
    ]);
// Characters outside the set that `modelledText` proves equal, and an output that is surely UTF-8:
// the engine answered these too, but could not tell them from the ones Python reads otherwise.
const CRLF = "- Implement: a\r\n- Land: b\r\n";
const LEFT: [name: string, argv: string[], row: Row, reason: string][] = [
  ["CRLF in assets", CHECK, { assets: "version: 1\r\n" }, "text needs Python"],
  ["a tab in assets", CHECK, { assets: "version:\t1\n" }, "text needs Python"],
  ["an emoji in assets", CHECK, { assets: 'note: "\u{1f680}"\n' }, "text needs Python"],
  ["CRLF in a policy", CHECK, { files: policy(CRLF) }, "text needs Python"],
  [
    "an emoji in a policy",
    ["policy"],
    { files: policy("- Land: \u{1f680}\n") },
    "text needs Python",
  ],
  ["Greek in a policy", ["policy"], { files: policy("- Land: \u03b1\n") }, "text needs Python"],
  [
    "PYTHONUTF8=0",
    ["severity"],
    { vars: { LANG: "C.UTF-8", PYTHONUTF8: "0" } },
    "Python output is not UTF-8",
  ],
];
const inRepo: Row = { files: FIELD, assets: "{}\n" };
for (const [name, argv, row] of [
  ["--repo .", [...CHECK, "--repo", "."], {}],
  ["--repo with a slash", [...CHECK, "--repo", "work/"], { cwd: "" }],
  ["--repo through ..", [...CHECK, "--repo", "../work"], {}],
  ["--repo as a full path", [...CHECK, "--repo", "SANDBOX/work"], { cwd: "" }],
  ["--repo through a link", [...CHECK, "--repo", "link"], { cwd: "", links: { link: "work" } }],
  ["a directory below the root", CHECK, { cwd: "work/.agents" }],
  ["a checkout with a space and a letter", CHECK, { dir: "mi año", cwd: "mi año" }],
  ["--assets", [...CHECK, "--assets", "other.yaml"], { files: { ...FIELD, "other.yaml": "{}\n" } }],
  ["--assets as a full path", [...CHECK, "--assets", "SANDBOX/assets.yaml"], {}],
  ["--review-required yes", ["policy", "--review-required", "yes"], {}],
  ["--review-required no", ["policy", "--review-required=no"], {}],
  ["--context-tokens", ["policy", "--context-tokens", "5", "--context-window", "9"], {}],
  ["severity --full", ["severity", "--full"], {}],
  ["a local catalog", CHECK, { catalog: "models:\n  - id: m\n    family: f\n" }],
  ["an empty local catalog", CHECK, { catalog: "{}\n" }],
  ["a Codex thread", CHECK, { vars: { CODEX_THREAD_ID: "0198-ab" } }],
  ["a named harness", CHECK, { vars: { AGENT_ORCHESTRATION_HARNESS: "claude" } }],
] as [string, string[], Row][])
  ROWS.push([name, argv, { ...inRepo, ...row }]);

for (const [name, argv, row, reason] of [...ROWS, ...LEFT] as typeof LEFT | typeof ROWS)
  void test(`${reason === undefined ? "native answer" : "left to Python"}: ${name}`, () => {
    const sandbox = realpathSync(mkdtempSync(join(tmpdir(), "base-answers-")));
    try {
      const put = (path: string, text: string | undefined) => {
        if (text === undefined) return;
        mkdirSync(dirname(path), { recursive: true });
        writeFileSync(path, text);
      };
      const work = join(sandbox, row.dir ?? "work");
      mkdirSync(work);
      assert.equal(spawnSync("git", ["init", "-q", work]).status, 0);
      for (const [file, text] of Object.entries(row.files ?? {})) put(join(work, file), text);
      const assetsPath = join(sandbox, "assets.yaml");
      put(assetsPath, row.assets);
      put(join(sandbox, "catalog.local.yaml"), row.catalog);
      for (const [from, to] of Object.entries(row.links ?? {}))
        symlinkSync(to, join(sandbox, from));
      const cwd = join(sandbox, row.cwd ?? "work");
      const env: Vars = {
        PATH: process.env.PATH ?? "",
        HOME: sandbox,
        PYTHONDONTWRITEBYTECODE: "1",
        AGENT_ORCHESTRATION_ASSETS: assetsPath,
        ...(row.vars ?? { LANG: "C.UTF-8" }),
      };
      const [command, ...args] = argv.map((arg) => arg.replace("SANDBOX", sandbox));
      const run = command === "severity" ? runSeverity : runPolicy;
      const spawned = (file: string, words: string[], extra: Vars = {}) => {
        const done = spawnSync(file, words, { cwd, encoding: "utf8", env: { ...env, ...extra } });
        return { exitCode: done.status, stdout: done.stdout, stderr: done.stderr };
      };
      const actual = guardDefer(argv, () => run(args, { cwd, assetsPath, env }));
      if (reason !== undefined) {
        assert.deepEqual(actual, { kind: "defer", reason });
        return;
      }
      const oracle = spawned("python3", [orch, command ?? "", ...args]);
      assert.deepEqual(actual, { kind: "handled", ...oracle });
      const binary = process.env.AO_TEST_RELEASE ?? "";
      if (binary === "") return;
      // The binary reads the bundled catalog of the skill around this script.
      const stub = join(sandbox, "skill/scripts/orch.py");
      put(stub, "raise SystemExit(97)\n");
      symlinkSync(
        join(dirname(dirname(orch)), "catalog.yaml"),
        join(sandbox, "skill/catalog.yaml"),
      );
      const vars = { AO_ENGINE: "ts", AO_PYTHON_CLI: stub };
      assert.deepEqual(spawned(binary, [command ?? "", ...args], vars), oracle);
    } finally {
      rmSync(sandbox, { recursive: true, force: true });
    }
  });
