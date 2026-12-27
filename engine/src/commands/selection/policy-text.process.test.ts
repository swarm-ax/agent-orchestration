import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";

import { guardDefer } from "../../../tooling/parity/write-guard.ts";
import { runPolicy, type SelectionResult } from "./entry.ts";

// Every text `policy --check` reads, with one character of each class put in each position. A
// character outside the modelled set must defer, a modelled one must answer what orch.py answers.
// A new field or class is one more line of a table.
const root = new URL("../../../../", import.meta.url).pathname;
const orch = join(root, "skills/agent-orchestration/scripts/orch.py");
const TEXT = "text needs Python";
const NOT_UTF8 = "Python output is not UTF-8";
const CATALOG = "local catalog needs Python";
const STRUCTURE = "assets structure needs Python";
const COMMAND = "retro land command";
const ANSWERS = "answers as Python";

type Setup = {
  policy?: string;
  agents?: string;
  assets?: string;
  catalog?: string;
  files?: string[];
  env?: Record<string, string>;
  args?: string[];
  /** Name of the checkout directory, and of the assets file beside it. */
  dir?: string;
  assetsName?: string;
  /** Run from this directory of a Git checkout. */
  sub?: string;
  /** Name that directory through a link outside the checkout. */
  link?: boolean;
  /** The outcome of an unmodelled character, and of `ñ`, where it is not the usual one. */
  odd?: string;
  letter?: string;
};
type Text = (c: string) => string;
type Slot = (c: string) => Setup;

const OK = "- Implement: a\n";
const RETRO = "preferences:\n  retro:\n    default_lane: ";
const BAD = "harnesses: {codex: {preferences: {retro: {default_lane: bad}}}}\n";
const MODE = "- Publish-mode: bad\n";
const LANES = '- Retro lanes: {"src/**": "direct"}\n';

const p =
  (text: Text, rest: Setup = {}): Slot =>
  (c) => ({ policy: text(c), ...rest });
const section =
  (text: Text, rest: Setup = {}): Slot =>
  (c) => ({ agents: text(c), ...rest });
const a =
  (text: Text, rest: Setup = {}): Slot =>
  (c) => ({ policy: OK, assets: text(c), ...early(c), ...rest });
const over = (text: Text, rest: Setup = {}): Slot =>
  a(text, { env: { AGENT_ORCHESTRATION_HARNESS: "codex" }, ...rest });
const cat =
  (text: Text): Slot =>
  (c) => ({ policy: OK, catalog: text(c), odd: CATALOG });
const env =
  (name: string, text: Text): Slot =>
  (c) => ({ policy: OK, assets: BAD, env: { CODEX_THREAD_ID: "t", [name]: text(c) } });
const pool =
  (entry: Text): Text =>
  (c) =>
    `providers: [{id: p}]\nharnesses: {codex: {providers: {p: {${entry(c)}}}}}\n`;
/** What the assets reader says of a CR inside a line, before the text check. */
const early = (c: string): Setup => (c === "\r" ? { odd: "assets need Python to read" } : {});
/** The JSON escape of `c`. */
const escaped = (c: string): string =>
  Array.from(
    { length: c.length },
    (_, at) => String.raw`\u` + c.charCodeAt(at).toString(16).padStart(4, "0"),
  ).join("");

const FILE_SLOTS: Record<string, Slot> = {
  "the policy start": p((c) => `${c}- Implement: a\n- Land: b\n`),
  "the policy start, twice": p((c) => `${c}${c}- Implement: a\n- Land: b\n`),
  "a bullet indent": p((c) => `${OK}${c}- Land: b\n`),
  "a bullet gap": p((c) => `${OK}-${c}Land: b\n`),
  "a known key's end": p((c) => `- Implement${c}: a\n`),
  "a known key": p((c) => `- Impl${c}ement: a\n`),
  "key markup": p((c) => `- **Implement${c}**: a\n`),
  "an unknown key": p((c) => `- Zz${c}y: a\n`),
  "a value's start": p((c) => `- Implement: ${c}a\n`),
  "a value's end": p((c) => `- Implement: a${c}\n`),
  "a value alone": p((c) => `- Implement: ${c}\n`),
  "the cut of a long value": p((c) => `- Implement: ${"a".repeat(199)}${c}${"b".repeat(40)}\n`),
  "a value of many": p((c) => `- Implement: a${c.repeat(219)}b\n`),
  "a continuation indent": p((c) => `${OK}${c}more\n`),
  "a continuation end": p((c) => `${OK}  more${c}\n`),
  "a blank line": p((c) => `${OK}${c}\n- Land: b\n`),
  "a heading gap": p((c) => `${OK}##${c}T\n- Land: b\n`),
  prose: p((c) => `${OK}note${c}x\n`),
  "a fence end": p((c) => `${OK}\`\`\`\nx\n\`\`\`${c}\n- Land: b\n`),
  "a gate name": p((c) => `${OK}review${c}options: x\n`),
  "the text after a gate name": p((c) => `${OK}review-options${c}: x\n`),
  "Retro outside a bullet": p((c) => `${c}Retro: {}\n${OK}`),
  "Retro as a numbered item": p((c) => `${c}. Retro = cap_exempt_severity\n${OK}`),
  "a Retro option in a rejected line": p((c) => `- Zz: ${c}cap_exempt_severity\n${OK}`),
  "a section heading": section((c) => `# T\n##${c}Orchestration\n${OK}`),
  "a section heading end": section((c) => `## Orchestration${c}\n${OK}`),
  "a section beside the policy": section((c) => `## Orchestration\n-${c}Land: b\n`, { policy: OK }),
  "a fixed choice": p((c) => `- Merge-queue: on${c}\n`),
  "a publish mode": p((c) => `- Publish-mode: a'${c}b\n`),
  "an owner language": p((c) => `- Owner-language: e${c}n\n`),
  "a repository name": p((c) => `- Repo-name: a${c}b\n`),
  "a high risk separator": p((c) => `- High risk: src/**${c};${c}lib/**\n`),
  "a high risk glob": p((c) => `- High risk: src/a${c}b/**\n`),
  "a high risk class": p((c) => `- High risk: class:auto${c}activating\n`),
  "a high risk source": (c) => ({
    policy: `- High risk: source:docs/a${c}b.md\n`,
    files: [`docs/a${c}b.md`],
  }),
  "a failure pattern": p((c) => `- Known failures: /E${c}+T/ => rerun\n`),
  "a failure command": p((c) => `- Known failures: /ET/ => \`${c}ab${c}\`\n`),
  "a JSON gap": p((c) => `- Surface: {"delegate_high_risk":${c}true}\n`),
  "a JSON key": p((c) => `- Surface: {"delegate_high_risk${c}": true}\n`, {
    letter: "unknown policy option",
  }),
  "a follow-up target": p((c) => `- Review-options: {"followup_target": "${c}"}\n`),
  "a fragment directory": p((c) => `- Review-options: {"changelog_fragment_dir": "a${c}b"}\n`),
  "an escape in a fragment directory": p(
    (c) => `- Review-options: {"changelog_fragment_dir": "a${escaped(c)}b"}\n`,
    { letter: TEXT },
  ),
  "a retro lane glob": p((c) => `- Retro lanes: {"src/a${c}b/**": "direct"}\n`),
  "an escape in a retro lane glob": p(
    (c) => `- Retro lanes: {"src/a${escaped(c)}b/**": "direct"}\n`,
    { letter: TEXT },
  ),
  "an escape in a choice": p((c) => `- Priority: {"default_reach": "repo${escaped(c)}"}\n`, {
    letter: TEXT,
  }),
  "a retro land command": p((c) => `${LANES}- Retro land: make${c}x\n`),
  "a retro land command in backticks": p((c) => `${LANES}- Retro land: \`make x${c}\`\n`),
  "a Retro option": p((c) => `- Retro: {"gate_min_resolved":${c}3}\n`, {
    letter: "strict policy options",
  }),

  "a link target": (c) => ({
    policy: `- Land: [d](gu${c}ide.md)\n`,
    files: [`gu${c}ide.md`],
  }),
  "a broken link target": p((c) => `- Land: [d](no${c}pe.md)\n`),
  "a link title": p((c) => `- Land: [d](guide.md${c}"t${c}")\n`, { files: ["guide.md"] }),
  "a link in a code span": p((c) => `- Land: \`[d](no${c}.md)\`\n`),

  "the assets start": a((c) => `${c}${RETRO}bad\n`),
  "an assets indent": a((c) => `preferences:\n${c}retro:\n    default_lane: bad\n`),
  "a deep assets indent": a((c) => `${RETRO}direct\n    ${c}cap_exempt_severity: bad\n`),
  "an assets key": (c) => ({
    policy: OK,
    assets: `preferences${c}:\n  retro:\n    default_lane: bad\n`,
    ...early(c),
    ...(c === "\x85" && { odd: "assets are not a mapping" }),
  }),
  "an unknown retro key": a((c) => `preferences:\n  retro:\n    zz${c}: 1\n`),
  "an assets scalar": a((c) => `${RETRO}direct${c}\n`, { odd: TEXT }),
  "a quoted assets scalar": a((c) => `${RETRO}"direct${c}"\n`),
  "the start of a comment line": a((c) => `${RETRO}bad\n${c}# x\n`),
  "a # inside a key": a((c) => `preferences:\n  retro:\n    "zz #${c}": 1\n`),
  "an assets comment": a((c) => `${RETRO}direct${c}# bad\n`),
  "a blank assets line": a((c) => `preferences:\n${c}\n  retro:\n    default_lane: bad\n`, {
    odd: TEXT,
  }),
  "an assets flow map": a((c) => `preferences: {retro: {default_lane:${c}bad}}\n`),
  "assets text no rule reads": a((c) => `notes: a${c}b\n${RETRO}bad\n`),
  "a provider ID": over(
    (c) =>
      `providers: [{id: p${c}q}]\nharnesses: {codex: {providers: {p${c}q: {service_tier: fast}}}}\n`,
  ),
  "an effort key": over(pool((c) => `effort_key: a${c}b`)),
  "an effort key alone": over(pool((c) => `effort_key: "${c}"`)),
  "a service tier": over(
    pool((c) => `service_tier: fast${c}`),
    { letter: STRUCTURE },
  ),
  "a harness name": over(
    (c) => `harnesses:\n  codex${c}:\n    preferences: {retro: {default_lane: bad}}\n`,
  ),
  "an overlay key": over((c) => `harnesses:\n  codex:\n    zz${c}: 1\n`, { letter: STRUCTURE }),
  "the local catalog start": cat((c) => `${c}models:\n  - id: m\n    family: f\n`),
  "a local catalog ID": cat((c) => `models:\n  - id: m${c}n\n    family: f\n`),
};
/** Positions a NUL cannot reach: no path, variable or argument holds one. */
const HOST_SLOTS: Record<string, Slot> = {
  "the harness override": env("AGENT_ORCHESTRATION_HARNESS", (c) => `${c}codex${c}`),
  "the harness override of --context-tokens": (c) => ({
    policy: OK,
    assets: "harnesses: {codex: {preferences: {context: {refresh_tokens: 4}}}}\n",
    env: { AGENT_ORCHESTRATION_HARNESS: `${c}codex${c}` },
    args: ["--repo", ".", "--context-tokens", "5"],
  }),
  "a harness override alone": env("AGENT_ORCHESTRATION_HARNESS", (c) => c),
  "the T3 thread": env("T3CODE_THREAD_ID", (c) => c),
  "the Codex thread": env("CODEX_THREAD_ID", (c) => c),
  "the assets path": (c) => ({ policy: OK, assets: RETRO + "bad\n", assetsName: `as${c}sets` }),
  "--assets": (c) => ({
    policy: OK,
    assets: RETRO + "bad\n",
    assetsName: `as${c}sets`,
    env: { AGENT_ORCHESTRATION_ASSETS: "/nonexistent/assets.yaml" },
    args: ["--repo", ".", "--check", "--assets", `SANDBOX/as${c}sets`],
  }),
  "--repo": (c) => ({ policy: MODE, dir: `wo${c}rk`, args: ["--repo", `../wo${c}rk`, "--check"] }),
  "the working directory": (c) => ({ policy: MODE, dir: `wo${c}rk`, args: ["--check"] }),
  "the directory of a retro repair": (c) => ({
    policy: OK,
    assets: RETRO + "bad\n",
    dir: `wo${c}rk`,
    args: ["--check"],
  }),
  "the directory of a flag repair": (c) => ({ dir: `wo${c}rk`, args: ["--context-window", "5"] }),
  "a working directory outside --repo": (c) => ({
    dir: `wo${c}rk`,
    args: ["--repo", "SANDBOX", "--check"],
  }),
  "the Git root's end": (c) => ({ policy: MODE, dir: `work${c}`, sub: "in", args: ["--check"] }),
  "a Git root behind a link": (c) => ({
    policy: MODE,
    dir: `wo${c}rk`,
    sub: "in",
    link: true,
    // Both read Git's output with universal newlines, so neither finds this root.
    ...(c === "\r" && { odd: ANSWERS }),
  }),
};

// One class for each behaviour seen to differ between Python and the engine, or between Pythons.
const ODD: [string, string][] = [
  ["U+00A0", "\u00a0"],
  ["U+001F", "\x1f"],
  ["U+FEFF", "\ufeff"],
  ["U+0085", "\x85"],
  ["CR", "\r"],
  ["a letter new in Unicode 17", "\u088f"],
  ["a symbol new in Unicode 17", "\u{1faea}"],
];

type Env = Record<string, string | undefined>;
type Run = (argv: string[], cwd: string, vars: Env) => SelectionResult;

function boxed<T>(spec: Setup, use: (argv: string[], cwd: string, vars: Env) => T): T {
  const sandbox = realpathSync(mkdtempSync(join(tmpdir(), "policy-text-")));
  try {
    const work = join(sandbox, spec.dir ?? "work");
    const inside = join(work, spec.sub ?? "");
    const assets = join(sandbox, spec.assetsName ?? "assets.yaml");
    const put = (path: string, text: string | undefined) => {
      if (text === undefined || path.includes("\0")) return;
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, text);
    };
    mkdirSync(inside, { recursive: true });
    if (spec.sub !== undefined) assert.equal(spawnSync("git", ["init", "-q", work]).status, 0);
    put(join(work, ".agents/orchestration.md"), spec.policy);
    put(join(work, "AGENTS.md"), spec.agents);
    for (const file of spec.files ?? []) put(join(work, file), "x\n");
    put(assets, spec.assets);
    put(join(sandbox, "catalog.local.yaml"), spec.catalog);
    if (spec.link === true) symlinkSync(inside, join(sandbox, "link"));
    const [repo, cwd] = spec.link === true ? ["link", sandbox] : [".", inside];
    const argv = spec.args ?? ["--repo", repo, "--check"];
    return use(
      argv.map((arg) => arg.replace("SANDBOX", sandbox)),
      cwd,
      {
        PATH: process.env.PATH,
        HOME: sandbox,
        LANG: "C.UTF-8",
        PYTHONDONTWRITEBYTECODE: "1",
        AGENT_ORCHESTRATION_ASSETS: assets,
        ...spec.env,
      },
    );
  } finally {
    rmSync(sandbox, { recursive: true, force: true });
  }
}

const engine: Run = (argv, cwd, vars) =>
  guardDefer(["policy", ...argv], () =>
    runPolicy(argv, { cwd, assetsPath: vars.AGENT_ORCHESTRATION_ASSETS ?? "", env: vars }),
  );
const python: Run = (argv, cwd, vars) => {
  const options = { cwd, encoding: "utf8", env: vars } as const;
  const run = spawnSync("python3", [orch, "policy", ...argv], options);
  return { kind: "handled", exitCode: run.status ?? -1, stdout: run.stdout, stderr: run.stderr };
};

/** The engine's reason to defer; without one, its answer must be Python's. */
const outcome = (spec: Setup): string =>
  boxed(spec, (argv, cwd, vars) => {
    const actual = engine(argv, cwd, vars);
    if (actual.kind === "defer") return actual.reason;
    assert.deepEqual(actual, python(argv, cwd, vars));
    return ANSWERS;
  });

function reads(name: string, slot: Slot, odd: [string, string][]): void {
  for (const [label, char] of odd)
    void test(`policy --check defers ${label} in ${name}`, () => {
      const spec = slot(char);
      assert.equal(outcome(spec), spec.odd ?? TEXT);
    });
  void test(`policy --check reads a letter in ${name}`, () => {
    const spec = slot("ñ");
    assert.equal(outcome(spec), spec.letter ?? ANSWERS);
  });
}
for (const [name, slot] of Object.entries(FILE_SLOTS)) reads(name, slot, [...ODD, ["NUL", "\0"]]);
for (const [name, slot] of Object.entries(HOST_SLOTS)) reads(name, slot, ODD);

const from = (low: number, high: number): string =>
  Array.from({ length: high - low + 1 }, (_, at) => String.fromCodePoint(low + at)).join("");
// Spelled apart from the engine's own class, so neither can change alone.
const MODELLED = [
  from(0x20, 0x7e),
  "¡§«°±¶·»¿×÷",
  from(0xc0, 0xd6),
  from(0xd8, 0xde),
  from(0xe0, 0xf6),
  from(0xf8, 0xff),
  from(0x2010, 0x2027),
  from(0x2030, 0x205e),
  from(0x2190, 0x23ff),
  from(0x2500, 0x2775),
  from(0x2794, 0x27bf),
].join("");

void test("policy --check answers for every modelled character, and only for those", () => {
  const spec: Setup = {
    policy: `- Implement: a${MODELLED}b\n- Zz${MODELLED.replace(":", "")}: a\n`,
    args: ["--repo", ".", "--full"],
  };
  assert.equal(outcome(spec), ANSWERS);
  boxed({ policy: OK }, (argv, cwd, vars) => {
    const wrong: string[] = [];
    // No range of the set is past U+3000, so a sample is enough there.
    for (let point = 0; point < 0x11_0000; point += point < 0x3000 ? 1 : 0x101) {
      if (point === 0x0a || (point >= 0xd800 && point < 0xe000)) continue;
      const char = String.fromCodePoint(point);
      writeFileSync(join(cwd, ".agents/orchestration.md"), `- Implement: a${char}b\n`);
      const handled = engine(argv, cwd, vars).kind === "handled";
      if (handled !== MODELLED.includes(char)) wrong.push(point.toString(16));
    }
    assert.deepEqual(wrong, []);
  });
});

// Python drops a line that is only a comment, but some characters end that line.
for (const [label, char, expected] of [
  ["U+00A0", "\u00a0", ANSWERS],
  ["U+FEFF", "\ufeff", ANSWERS],
  ["a letter outside the set", "\u03a9", ANSWERS],
  ["a letter new in Unicode 17", "\u088f", ANSWERS],
  ["an emoji", "\u{1f680}", ANSWERS],
  ["a digit outside ASCII", "\u0663", ANSWERS],
  ["U+0085", "\x85", TEXT],
  ["U+2028", "\u2028", TEXT],
  ["U+001C", "\x1c", TEXT],
  ["U+001F", "\x1f", TEXT],
  ["U+000B", "\v", TEXT],
] as const)
  void test(`policy --check reads a comment line that holds ${label}`, () => {
    for (const assets of [
      `# a${char}retro: {\n${RETRO}bad\n`,
      `preferences: {retro: {\n  # ${char}\n  default_lane: bad}}\n`,
      `${RETRO}bad\n    # a${char}cap_exempt_severity: bad`,
    ])
      assert.equal(outcome({ policy: OK, assets }), expected, assets);
  });

// Outside UTF-8, Python prints, or fails to print, other bytes than the engine.
const LOCALE = "non-ASCII output outside a UTF-8 locale";
const LINKED = { policy: "- Land: [café](guide.md)\n", files: ["guide.md"] };
const LATIN = { LC_ALL: "en_US.iso88591", PYTHONUTF8: "0" };
const SOURCE = { policy: "- High risk: source:docs/ñ.md\n", files: ["docs/ñ.md"] };
const FAR = `- Land: ${"a ".repeat(120)}[d](café.md)\n`;
for (const [name, spec, expected] of [
  ["a link label", { ...LINKED, env: LATIN }, LOCALE],
  ["a link label with --full", { ...LINKED, env: LATIN, args: ["--full", "--check"] }, LOCALE],
  ["a link label without --check", { ...LINKED, env: LATIN, args: ["--repo", "."] }, LOCALE],
  ["a broken link", { policy: "- Land: [d](café.md)\n", env: LATIN }, LOCALE],
  ["a quoted value", { policy: "- Publish-mode: café\n", env: LATIN }, LOCALE],
  ["a retro key", { policy: OK, assets: "preferences: {retro: {ñ: 1}}\n", env: LATIN }, LOCALE],
  ["a repository path", { policy: MODE, dir: "señal", env: LATIN }, LOCALE],
  ["the mark of a cut value", { policy: `- Land: ${"a".repeat(230)}\n`, env: LATIN }, LOCALE],
  ["a link past the cut", { policy: FAR, files: ["café.md"], env: LATIN }, LOCALE],
  ["a link in a failed C locale", { ...LINKED, env: { LC_ALL: "C", PYTHONUTF8: "0" } }, LOCALE],
  ["another output encoding", { policy: OK, env: { PYTHONIOENCODING: "utf-16" } }, NOT_UTF8],
  [
    "a source that --review-required does not print",
    { ...SOURCE, env: LATIN, args: ["--repo", ".", "--review-required", "yes"] },
    LOCALE,
  ],
  ["a Git root", { policy: OK, dir: "señal", sub: "in", args: ["--check"], env: LATIN }, LOCALE],
  [
    "a Git root behind a retro repair",
    { assets: RETRO + "bad\n", dir: "señal", sub: "in", args: ["--check"], env: LATIN },
    LOCALE,
  ],
  ["ASCII alone", { policy: OK, env: LATIN }, ANSWERS],
  ["UTF-8", LINKED, ANSWERS],
  ["UTF-8 mode", { ...LINKED, env: { LC_ALL: "C", PYTHONUTF8: "1" } }, ANSWERS],
] as [string, Setup, string][])
  void test(`policy --check in another encoding: ${name}`, () => {
    assert.equal(outcome(spec), expected);
  });

// Python wants a command that is not blank, bare or in one pair of backticks.
for (const [command, expected] of [
  ["make x", ANSWERS],
  ["`make x`", ANSWERS],
  ["` make x `", ANSWERS],
  ["`make x", COMMAND],
  ["make x`", COMMAND],
  ["` `", COMMAND],
  ["``", COMMAND],
] as const)
  void test(`policy --check reads the Retro land command ${command}`, () => {
    const spec: Setup = { policy: `${LANES}- Retro land: ${command}\n` };
    assert.equal(outcome(spec), expected);
    const oracle = boxed(spec, python);
    assert.ok(oracle.kind === "handled");
    assert.equal(oracle.exitCode, expected === ANSWERS ? 0 : 1, oracle.stdout);
  });
