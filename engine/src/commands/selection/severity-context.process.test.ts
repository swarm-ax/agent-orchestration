import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";

import { dispatchSliceA } from "../../slice-router/entry.ts";

// Differential parity of `severity` and `policy --context-tokens`: the real orch.py and the
// dispatcher see the same HOME, files and harness variables. A handled case must match stdout,
// stderr and exit code byte for byte; a defer case only has to hand over to Python.
const root = new URL("../../../../", import.meta.url).pathname;
const oracle = join(root, "skills/agent-orchestration/scripts/orch.py");

type Case = {
  name: string;
  command: "severity" | "policy";
  args: string[];
  assets?: string | Uint8Array;
  /** catalog.local.yaml next to assets.yaml. */
  local?: string;
  /** Lines of `.agents/orchestration.md` below the working directory. */
  policy?: string[];
  env?: Record<string, string>;
  /** Extra files or links, and the directory below the working one to run in. */
  setup?: (work: string) => void;
  cwd?: string;
  defers?: boolean;
};

const scale = (prefix: string, indent = "  "): string =>
  ["P0", "P1", "P2", "P3", "P4"]
    .map((level) => `${indent}  ${level}: ${prefix} ${level}`)
    .join("\n");
const prefs = (body: string): string => "preferences:\n" + body + "\n";
const custom = prefs("  severity_scale:\n" + scale("base"));
const overlay = (body: string, base = custom): string =>
  base + "harnesses:\n  t3:\n    preferences:\n" + body + "\n";
const t3 = { T3CODE_THREAD_ID: "t-1" };

const severity = (name: string, extra: Partial<Case> = {}): Case => ({
  name: "severity " + name,
  command: "severity",
  args: [],
  ...extra,
});

const severityCases: Case[] = [
  severity("default without assets"),
  severity("default with --full", { args: ["--full"] }),
  severity("configured", { assets: custom }),
  severity("--assets names the file", { args: ["--assets", "other.yaml"], assets: custom }),
  severity("--assets= names the file", { args: ["--assets=other.yaml"], assets: custom }),
  severity("empty --assets", { args: ["--assets="], assets: custom, defers: true }),
  severity("empty --assets value", { args: ["--assets", ""], assets: custom, defers: true }),
  severity("missing a level", {
    assets: prefs("  severity_scale:\n    P0: a\n    P1: b"),
  }),
  severity("extra level", { assets: prefs("  severity_scale:\n" + scale("x") + "\n    P5: y") }),
  severity("blank text", {
    assets: prefs('  severity_scale:\n    P0: "  "\n    P1: b\n    P2: c\n    P3: d\n    P4: e'),
  }),
  severity("number text", {
    assets: prefs("  severity_scale:\n    P0: 1\n    P1: b\n    P2: c\n    P3: d\n    P4: e"),
  }),
  severity("not a map", { assets: prefs("  severity_scale: none") }),
  severity("overlay replaces", {
    assets: overlay("      severity_scale:\n" + scale("t3", "    ")),
    env: t3,
  }),
  severity("overlay of another harness", {
    assets: overlay("      severity_scale:\n" + scale("t3", "    ")),
    env: { CODEX_THREAD_ID: "c-1" },
  }),
  severity("overlay without a harness", {
    assets: overlay("      severity_scale:\n" + scale("t3", "    ")),
  }),
  severity("harness named by override", {
    assets: overlay("      severity_scale:\n" + scale("t3", "    ")),
    env: { AGENT_ORCHESTRATION_HARNESS: " t3 " },
  }),
  severity("partial overlay is invalid", {
    assets: overlay("      severity_scale:\n        P0: only"),
    env: t3,
  }),
  severity("scalar overlay is invalid", { assets: overlay("      severity_scale: 3"), env: t3 }),
  severity("null overlay", { assets: overlay("      severity_scale:"), env: t3 }),
  severity("unrelated overlay keeps base", {
    assets: overlay("      tick:\n        interval_minutes: 5"),
    env: t3,
  }),
  severity("overlay preferences not a map", {
    assets: custom + "harnesses:\n  t3:\n    preferences: 1\n",
    env: t3,
  }),
  severity("harnesses not a map", { assets: custom + "harnesses: 1\n", env: t3 }),
  severity("duplicate providers", {
    assets: custom + "providers:\n  - id: pool\n  - id: Pool\n",
    defers: true,
  }),
  severity("unreadable YAML root", { assets: "- a\n", defers: true }),
  severity("invalid UTF-8", { assets: Uint8Array.from([255, 10]), defers: true }),
  severity("unknown flag", { args: ["--nope"], defers: true }),
  severity("abbreviated flag", { args: ["--asse", "x"], defers: true }),
  severity("repeated flag", { args: ["--assets", "a", "--assets", "b"], defers: true }),
];

const context = (name: string, args: string[], extra: Partial<Case> = {}): Case => ({
  name: "context " + name,
  command: "policy",
  args,
  ...extra,
});
const tokens = (count: string, ...rest: string[]): string[] => ["--context-tokens", count, ...rest];
const window = (count: string): string[] => ["--context-window", count];
const refresh = (body: string): string => prefs("  context:\n" + body);
const local = [
  "models:",
  "  - id: local-small",
  "    family: local",
  "    context_window: 1000",
  "  - id: local-none",
  "    family: local",
  "",
].join("\n");
const project = ['- Context: {"refresh_tokens": 900}'];

const contextCases: Case[] = [
  context("below the percent", tokens("1000", ...window("200000"))),
  context("with --repo", ["--repo", ".", ...tokens("1000", ...window("200000"))]),
  context("at the percent", tokens("150000", ...window("200000"))),
  context("rounds the threshold up", tokens("2", ...window("3"))),
  context("no window", tokens("1000")),
  context("negative tokens", tokens("-1")),
  context("negative tokens with =", ["--context-tokens=-1"]),
  context("zero window", tokens("1", ...window("0"))),
  context("policy tokens", tokens("900"), { policy: project }),
  context("policy wins over assets", tokens("899"), {
    policy: project,
    assets: refresh("    refresh_tokens: 10"),
  }),
  context("policy percent wins over assets tokens", tokens("5", ...window("10")), {
    policy: ['- Context: {"refresh_percent": 50}'],
    assets: refresh("    refresh_tokens: 1"),
  }),
  context("policy disables", tokens("900"), { policy: ['- Context: {"refresh_percent": null}'] }),
  context("assets tokens", tokens("10"), { assets: refresh("    refresh_tokens: 10") }),
  context("assets percent", tokens("1", ...window("10")), {
    assets: refresh("    refresh_percent: 10"),
  }),
  context("assets auto", tokens("1", ...window("10")), {
    assets: refresh("    refresh_tokens: auto"),
  }),
  context("assets disabled", tokens("1"), { assets: refresh("    refresh_tokens:") }),
  context("assets invalid", tokens("1", ...window("10")), {
    assets: refresh("    refresh_tokens: soon\n    refresh_percent: 101"),
  }),
  context("assets float", tokens("1", ...window("10")), {
    assets: refresh("    refresh_tokens: 1.0"),
    defers: true,
  }),
  context("assets overlay", tokens("7"), {
    assets:
      refresh("    refresh_tokens: 100") +
      "harnesses:\n  t3:\n    preferences:\n      context:\n        refresh_tokens: 7\n",
    env: t3,
  }),
  context("assets overlay replaces the map", tokens("100", ...window("1000")), {
    assets:
      refresh("    refresh_tokens: 100") +
      "harnesses:\n  t3:\n    preferences:\n      context: 1\n",
    env: t3,
  }),
  context("catalog model", tokens("750", "--context-model", "local-small"), { local }),
  context("catalog model with effort", tokens("749", "--context-model", "local-small @ high"), {
    local,
  }),
  context("bundled model", tokens("1000", "--context-model", "claude-opus-5-5")),
  context("unknown model", tokens("1000", "--context-model", "nope")),
  context("model without a window", tokens("1000", "--context-model", "local-none"), { local }),
  context("float window", tokens("1", "--context-model", "local-small"), {
    local: local.replace("1000", "1000.0"),
    defers: true,
  }),
  context("invalid policy value", tokens("1"), {
    policy: ['- Context: {"refresh_tokens": 1.5}'],
    defers: true,
  }),
  context("window and model", tokens("1", ...window("1"), "--context-model", "x"), {
    defers: true,
  }),
  context("window without tokens", window("1")),
  context("model without tokens", ["--context-model", "x"]),
  context("empty model", tokens("1", "--context-model="), { defers: true }),
  context("empty assets", tokens("1", "--assets="), { defers: true }),
  context("tokens with --check", ["--check", ...tokens("1")], { defers: true }),
  context("tokens with review", ["--review-required", "no", ...tokens("1")], { defers: true }),
  context("grouped digits", tokens("1_000"), { defers: true }),
  context("huge window", tokens("1", ...window("9007199254740991")), { defers: true }),
  context("option-like model", tokens("1", "--context-model", "-x"), { defers: true }),
];

// Review cases: forms the engine would answer differently from Python (or never answer at all).
const extra = custom.replaceAll("base", "extra");
const paths = (work: string): void => {
  lay(join(work, "extra.yaml"), extra);
  lay(join(work, "deep/extra.yaml"), custom);
  mkdirSync(join(work, "deep/dir"));
  symlinkSync("deep/dir", join(work, "link"));
};
const stale = { GIT_COMMON_DIR: "/nonexistent" };
const repository = (work: string): void => {
  assert.equal(spawnSync("git", ["init", "-q"], { cwd: work }).status, 0);
  mkdirSync(join(work, "sub"));
};
const arabic = prefs(
  "  severity_scale:\n    P0: \u0661\n    P1: b\n    P2: c\n    P3: d\n    P4: e",
);

const reviewCases: Case[] = ["severity", "context"].flatMap((kind) => {
  const make = (name: string, args: string[], rest: Partial<Case> = {}): Case =>
    kind === "severity"
      ? severity(name, { args, defers: true, ...rest })
      : context(name, [...tokens("20"), ...args], { defers: true, ...rest });
  return [
    make("option-like --assets", ["--assets", "-h"]),
    ...["link/../extra.yaml", "extra.yaml/", "extra.yaml/.", "extra.yaml/child", "deep"].map(
      (path) => make("--assets " + path, ["--assets", path], { setup: paths }),
    ),
    make("non-ASCII digits", [], { assets: arabic }),
    make("non-ASCII digits in a comment line", [], {
      assets: `# \u0661\n${custom}`,
      defers: false,
    }),
    make("non-ASCII digits in a comment line after a tab", [], {
      assets: `\t# \u0661\n${custom} \t # \u0661\n`,
      defers: false,
    }),
    make("non-ASCII digits after a tab inside a comment line", [], {
      assets: `\t#\t\u0661\n${custom}# a \t \u0661\t\n`,
      defers: false,
    }),
    make("non-ASCII digits after a separator inside a comment line", [], {
      assets: `#\x1c\u0661\n${custom}`,
    }),
  ];
});
reviewCases.push(
  context("stale GIT_COMMON_DIR", tokens("950"), {
    policy: project,
    setup: repository,
    cwd: "sub",
    env: stale,
    defers: true,
  }),
  context("stale GIT_DIR", tokens("950"), { env: { GIT_DIR: "/nonexistent" }, defers: true }),
  severity("stale GIT_COMMON_DIR reads no repository", { env: stale }),
  context("harmless GIT variables", tokens("950"), {
    env: { GIT_EDITOR: "true", GIT_PAGER: "cat", GIT_AUTHOR_NAME: "a" },
  }),
);

// A blocking open cannot be interrupted in this process, so each FIFO runs in a child.
for (const [command, args, name] of [
  ["severity", [], "assets.yaml"],
  ["policy", ["--context-tokens", "20"], "assets.yaml"],
  ["policy", ["--context-tokens", "20", "--context-model", "x"], "catalog.local.yaml"],
] as const)
  await test(`${command} never opens a FIFO ${name}`, () => {
    const sandbox = mkdtempSync(join(tmpdir(), "severity-fifo-"));
    try {
      const assets = join(sandbox, "assets.yaml");
      const fifo = join(sandbox, name);
      assert.equal(spawnSync("mkfifo", [fifo]).status, 0);
      const entry = new URL("../../slice-router/entry.ts", import.meta.url).href;
      const ctx = {
        cwd: sandbox,
        route: {
          assets: { preferences: { runtime: { engine: "ts" } } },
          env: { PATH: process.env.PATH, HOME: sandbox },
          nativeAvailable: true,
          nodeAvailable: true,
        },
      };
      const script = `import { dispatchSliceA } from ${JSON.stringify(entry)};
console.log(dispatchSliceA(${JSON.stringify(command)}, ${JSON.stringify([...args, "--assets", assets])}, ${JSON.stringify(ctx)}).status);`;
      const run = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
        encoding: "utf8",
        timeout: 20_000,
      });
      assert.equal(run.stdout, "defer\n", run.error?.message ?? run.stderr);
    } finally {
      rmSync(sandbox, { recursive: true, force: true });
    }
  });

const listing = (dir: string): string[] => readdirSync(dir, { recursive: true }).map(String).sort();

function lay(path: string, data: string | Uint8Array): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, data);
}

for (const spec of [...severityCases, ...contextCases, ...reviewCases]) {
  await test(spec.name, () => {
    const sandbox = mkdtempSync(join(tmpdir(), "severity-context-"));
    try {
      const home = join(sandbox, "home");
      const work = join(sandbox, "work");
      mkdirSync(home);
      mkdirSync(work);
      const assets = join(home, "assets.yaml");
      if (spec.assets !== undefined) {
        lay(assets, spec.assets);
        lay(join(work, "other.yaml"), spec.assets);
      }
      if (spec.local !== undefined) lay(join(home, "catalog.local.yaml"), spec.local);
      if (spec.policy !== undefined)
        lay(join(work, ".agents/orchestration.md"), spec.policy.join("\n") + "\n");
      spec.setup?.(work);
      const cwd = join(work, spec.cwd ?? "");
      const env = {
        PATH: process.env.PATH,
        HOME: home,
        AGENT_ORCHESTRATION_ASSETS: assets,
        LANG: "C.UTF-8",
        PYTHONDONTWRITEBYTECODE: "1",
        ...spec.env,
      };
      const before = [listing(home), listing(work)];
      const actual = dispatchSliceA(spec.command, spec.args, {
        cwd,
        route: {
          assets: { preferences: { runtime: { engine: "ts" } } },
          env,
          nativeAvailable: true,
          nodeAvailable: true,
        },
      });
      assert.deepEqual([listing(home), listing(work)], before);
      const python = () =>
        spawnSync("python3", ["-I", oracle, spec.command, ...spec.args], {
          cwd,
          encoding: "utf8",
          env,
          timeout: 20_000,
        });
      if (spec.defers === true) {
        if (actual.status === "defer") return;
        const real = python();
        assert.fail(
          `answered ${JSON.stringify(actual)}; Python: ${JSON.stringify([real.stdout, real.status])}`,
        );
      }
      const expected = python();
      assert.equal(actual.status, "handled", JSON.stringify(actual));
      assert.deepEqual(
        [actual.stdout, actual.stderr, actual.exitCode],
        [expected.stdout, expected.stderr, expected.status],
      );
    } finally {
      rmSync(sandbox, { recursive: true, force: true });
    }
  });
}
