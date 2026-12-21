import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";

import {
  runClassify,
  runPolicy,
  runSurface,
  type SelectionEnv,
  type SelectionResult,
} from "./entry.ts";

// Differential parity: every case runs the real orch.py in a throwaway HOME and the TS port on the
// same files. `handled` cases must match stdout, stderr and exit code byte for byte and leave the
// sandbox untouched; `defer` cases must hand over to Python (the port refuses to guess).
const root = new URL("../../../../", import.meta.url).pathname;
const skill = join(root, "skills/agent-orchestration");
const oracle = process.env.ORCH_BIN ?? "";
const orch =
  oracle !== ""
    ? { file: oracle, lead: [] as string[] }
    : { file: "python3", lead: [join(skill, "scripts/orch.py")] };

type Kind = "classify" | "surface" | "policy";
type Case = {
  name: string;
  kind: Kind;
  args: string[];
  /** Files below the working directory, e.g. `.agents/orchestration.md`. */
  files?: Record<string, string | Uint8Array>;
  assets?: string;
  /** Extra files next to assets.yaml. */
  home?: Record<string, string>;
  /** Symbolic links below the working directory: path -> target. */
  links?: Record<string, string>;
  defers?: boolean;
};

// "- Implement: " followed by a byte that is not UTF-8.
const invalid = Uint8Array.from([...Buffer.from("- Implement: "), 255, 10]);
const rubric = (...scores: number[]): string[] =>
  ["size", "uncertainty", "deps", "consequences", "verification", "coordination"].flatMap(
    (key, at) => [`--${key}`, String(scores[at] ?? 0)],
  );
const policy = (...lines: string[]): Record<string, string> => ({
  ".agents/orchestration.md": "# Orchestration policy\n\n" + lines.join("\n") + "\n",
});
const prefs = (...lines: string[]): string =>
  "preferences:\n" + lines.map((l) => "  " + l).join("\n") + "\n";
const classify = (name: string, args: string[], extra: Partial<Case> = {}): Case => ({
  name: "classify " + name,
  kind: "classify",
  args,
  ...extra,
});
const surface = (name: string, args: string[], extra: Partial<Case> = {}): Case => ({
  name: "surface " + name,
  kind: "surface",
  args,
  ...extra,
});
const policyCase = (
  name: string,
  files: Record<string, string | Uint8Array> | undefined,
  extra: Partial<Case> = {},
): Case => ({
  name: "policy " + name,
  kind: "policy",
  args: ["--repo", "."],
  ...(files === undefined ? {} : { files }),
  ...extra,
});

const cases: Case[] = [
  classify("trivial", rubric(0, 0, 0, 0, 0, 0)),
  classify("trivial boundary", rubric(1, 0, 0, 2, 0, 1)),
  classify("standard", rubric(1, 1, 1, 1, 0, 2)),
  classify("hard", rubric(2, 1, 1, 0, 2, 0)),
  classify("hard upper bound", rubric(2, 2, 2, 2, 0, 1)),
  classify("frontier", rubric(2, 2, 2, 0, 2, 2)),
  classify("glued values and --full", [
    ...rubric(1, 0, 1, 1, 0, 1).slice(0, 2),
    "--uncertainty=0",
    ...rubric(1, 0, 1, 1, 0, 1).slice(4),
    "--full",
  ]),
  classify("custom tiers", rubric(0, 0, 0, 0, 0, 2), {
    assets: prefs(
      "orchestrator:",
      "  tiers:",
      "    0: T2",
      '    "1": T4',
      "    2: T9",
      "    7: T1  # ignored key",
    ),
  }),
  classify("other preferences and lists around tiers", rubric(0, 0, 0, 0, 0, 0), {
    assets:
      "models:\n- id: a\n  tier: T1\npreferences:\n  below_tier: true # note\n  orchestrator:\n    ladder:\n    - a:b@high\n    tiers:\n      0: T3\ngroups:\n  x: 1\n",
  }),
  classify("assets flag", [...rubric(0, 0, 0, 0, 0, 1), "--assets", "alt.yaml"], {
    files: { "alt.yaml": prefs("orchestrator:", "  tiers:", "    1: T4") },
  }),
  classify("missing assets flag path", [...rubric(0, 0, 0, 0, 0, 1), "--assets", "nowhere.yaml"]),
  classify("repeated flag keeps the last", [...rubric(1, 1, 1, 1, 1, 1), "--size", "0"]),
  classify("score out of range", [
    ...rubric(1, 1, 1, 1, 1, 1).slice(0, 0),
    "--size",
    "3",
    ...rubric(0, 0, 0, 0, 0, 0).slice(2),
  ]),
  classify("negative score", ["--size", "-1", ...rubric(0, 0, 0, 0, 0, 0).slice(2)]),
  classify("missing scores", ["--size", "1"]),
  classify("no arguments", []),
  classify("flow-style tiers", rubric(0, 0, 0, 0, 0, 0), {
    assets: prefs("orchestrator:", "  tiers: {0: T2}"),
  }),
  classify("assets without a top-level mapping", rubric(0, 0, 0, 0, 0, 0), {
    assets: "this is not yaml\n",
    defers: true,
  }),
  classify("assets that are a list", rubric(0, 0, 0, 0, 0, 0), {
    assets: "- a\n- b\n",
    defers: true,
  }),
  classify("scalar orchestrator preference", rubric(0, 0, 0, 0, 0, 2), {
    assets: prefs("orchestrator: 5"),
  }),
  classify("irregular sibling indentation", rubric(0, 0, 0, 0, 0, 0), {
    assets: "preferences:\n  orchestrator:\n    tiers:\n       1: T2\n      0: T3\n",
  }),
  classify("empty assets file", rubric(0, 0, 0, 0, 0, 2), { assets: "" }),
  classify("unknown flag", [...rubric(0, 0, 0, 0, 0, 0), "--bogus"], { defers: true }),
  classify("non-numeric score", ["--size", "x", ...rubric(0, 0, 0, 0, 0, 0).slice(2)], {
    defers: true,
  }),

  surface("defaults", []),
  surface("phases at threshold", ["--phases", "3", "--approved"]),
  surface("phases below threshold", ["--phases", "2"]),
  surface("children at threshold", ["--children", "4", "--approved"]),
  surface("hours at threshold", ["--expected-hours", "4", "--approved"]),
  surface("fractional hours", ["--expected-hours", "3.5"]),
  surface("stacked", ["--stacked", "--approved"]),
  surface("owner steers wins over phases", ["--owner-steers", "--phases", "9", "--approved"]),
  surface("no conversations harness", ["--no-conversations", "--phases", "9", "--stacked"]),
  surface("assets raise thresholds", ["--phases", "3", "--stacked"], {
    assets: prefs("surface:", "  orchestrator_min_phases: 5", "  orchestrator_on_stacked: false"),
  }),
  surface("assets lower thresholds", ["--phases", "2", "--approved"], {
    assets: prefs("surface:", "  orchestrator_min_phases: 2"),
  }),
  surface("invalid asset values fall back", ["--phases", "3", "--approved"], {
    assets: prefs("surface:", "  orchestrator_min_phases: 0", "  orchestrator_on_stacked: yes"),
  }),
  surface("decimal asset threshold needs the Python reader", ["--phases", "3", "--approved"], {
    assets: prefs("surface:", "  orchestrator_min_phases: 1.5"),
    defers: true,
  }),
  surface("policy overrides assets", ["--phases", "3", "--approved"], {
    assets: prefs("surface:", "  orchestrator_min_phases: 2"),
    files: policy('- Surface: {"orchestrator_min_phases": 5}'),
  }),
  surface("conversations allowed by assets and policy", ["--phases", "3"], {
    assets: prefs("new_conversations: allow"),
    files: policy("- Conversations: allow"),
  }),
  surface("negative counts", ["--phases", "-1"]),
  surface("negative hours", ["--expected-hours", "-2"]),
  surface("invalid Surface policy", ["--phases", "3"], {
    files: policy('- Surface: {"orchestrator_min_phases": 0}'),
    defers: true,
  }),
  surface("malformed Surface policy", [], { files: policy("- Surface: not json"), defers: true }),
  surface("duplicate Surface policy", [], {
    files: policy("- Surface: {}", "- Surface: {}"),
    defers: true,
  }),
  surface("non-UTF-8 policy", [], {
    files: {
      ".agents/orchestration.md": invalid,
    },
    defers: true,
  }),
  surface("non-ASCII policy text", ["--phases", "3", "--approved"], {
    files: policy("- Implement: héllo → wörld"),
  }),
  surface("hold records a ledger row", ["--phases", "3"], { defers: true }),
  surface("repo comparison", ["--repo", "other", "--approved"], { defers: true }),
  surface("conversations denied by policy", ["--phases", "3", "--approved"], {
    files: policy("- Conversations: ask"),
    assets: prefs("new_conversations: allow"),
  }),
  surface("existing gate index", ["--phases", "3", "--approved"], {
    home: { "ledger.jsonl.gates.json": "{}" },
    defers: true,
  }),
  surface("nan hours", ["--expected-hours", "nan"], { defers: true }),
  surface("negative zero hours", ["--expected-hours", "-0"]),
  surface("negative one hour", ["--expected-hours", "-1"]),
  surface("negative fractional hours", ["--expected-hours=-0.5"]),
  surface("minus-word hours", ["--expected-hours", "-abc"], { defers: true }),
  surface("minus-nan hours", ["--expected-hours", "-nan"], { defers: true }),
  surface("minus-inf hours", ["--expected-hours", "-inf"], { defers: true }),
  surface("empty phases", ["--phases="], { defers: true }),
  surface("empty children", ["--children="], { defers: true }),
  surface("empty expected hours", ["--expected-hours="], { defers: true }),
  surface("dangling policy link", ["--phases", "3", "--approved"], {
    links: { ".agents/orchestration.md": "missing.md" },
    defers: true,
  }),
  surface("dangling AGENTS.md link", [], { links: { "AGENTS.md": "missing.md" }, defers: true }),
  surface("agents path is a file", [], { files: { ".agents": "not a directory\n" }, defers: true }),

  policyCase("missing", undefined),
  policyCase("empty agents directory", { ".agents/README.md": "x\n" }),
  policyCase(
    "plain fields",
    policy(
      "- Implement: use subagents",
      "- Land: queue",
      "- Evidence: logs",
      "- Conversations: allow",
      '- Surface: {"orchestrator_min_phases": 5}',
    ),
  ),
  policyCase("plain fields in full mode", policy("- Review: cross-family", "- PR: squash"), {
    args: ["--repo", ".", "--full"],
  }),
  policyCase("key spelling is case-insensitive", policy("- implement: a", "* LAND: queue")),
  policyCase(
    "continuation lines join with one space",
    policy("- Implement: first", "  continued here", "\tand here"),
  ),
  policyCase("headings reset continuation", policy("- Implement: a", "## Notes", "- Land: b")),
  policyCase("preamble text before bullets is ignored", {
    ".agents/orchestration.md": "Intro prose\n\n- Implement: a\n",
  }),
  policyCase("invalid UTF-8 is replaced", {
    ".agents/orchestration.md": invalid,
  }),
  policyCase("CRLF and BOM", {
    ".agents/orchestration.md": "\ufeff- Implement: a\r\n- Land: b\r\n",
  }),
  policyCase("long field is truncated", policy("- Implement: " + "word ".repeat(70))),
  policyCase("long field is kept in full mode", policy("- Implement: " + "word ".repeat(70)), {
    args: ["--repo", ".", "--full"],
  }),
  policyCase(
    "subdirectory falls back to checkout root",
    { ...policy("- Implement: root"), "pkg/file.txt": "x\n" },
    { args: ["--repo", "pkg"] },
  ),
  policyCase("dangling policy link", undefined, {
    links: { ".agents/orchestration.md": "missing.md" },
    defers: true,
  }),
  policyCase("dangling AGENTS.md link", undefined, {
    links: { "AGENTS.md": "missing.md" },
    defers: true,
  }),
  policyCase("agents path is a file", { ".agents": "not a directory\n" }, { defers: true }),
  policyCase(
    "policy symlink to a file",
    { "real.md": "- Implement: a\n" },
    {
      links: { ".agents/orchestration.md": "../real.md" },
    },
  ),
  policyCase("agents file without a section", { "AGENTS.md": "# A\n\nplain\n" }),
  // Everything below is deferred: the oracle prints diagnostics or needs machinery the port lacks.
  policyCase(
    "typed fields",
    policy("- Skill-version: >=0.1.0", "- High risk: a/**", "- Models: ui → family:openai"),
    { defers: true },
  ),
  policyCase("emphasised key markup", policy("- **Implement**: a")),
  policyCase("fenced block", {
    ".agents/orchestration.md": "```\n- Implement: a\n```\n- Land: b\n",
  }),
  policyCase("unknown key", policy("- Implement: a", "- Frobnicate: b"), { defers: true }),
  policyCase("nested bullet", policy("- Implement: a", "  - nested: b"), { defers: true }),
  policyCase("plus bullet", policy("+ Land: c"), { defers: true }),
  policyCase("bullet without a colon", policy("- not a key value"), { defers: true }),
  policyCase("stray text after a bullet", policy("- Implement: a", "", "stray text"), {
    defers: true,
  }),
  policyCase("duplicate key", policy("- Implement: a", "- Implement: b"), { defers: true }),
  policyCase("empty value", policy("- Land:"), { defers: true }),
  policyCase("invalid Surface", policy('- Surface: {"orchestrator_on_stacked": 3}'), {
    defers: true,
  }),
  policyCase("unknown Surface option", policy('- Surface: {"nope": 1}'), { defers: true }),
  policyCase("agents section", { "AGENTS.md": "# A\n\n## Orchestration\n- Implement: a\n" }),
  policyCase("retro settings", policy('- Retro lanes: {"default": "direct"}'), { defers: true }),
  policyCase("review gate settings", policy("- Review-options: {}"), { defers: true }),
  policyCase("check mode", policy("- Implement: a"), {
    args: ["--repo", ".", "--check"],
    defers: true,
  }),
  policyCase("review required mode", policy("- Implement: a"), {
    args: ["--repo", ".", "--review-required", "yes"],
    defers: true,
  }),
  policyCase("repo directory missing", undefined, { args: ["--repo", "absent"], defers: true }),
];

function listing(dir: string): string[] {
  return readdirSync(dir, { recursive: true }).map(String).sort();
}

function lay(dir: string, files: Record<string, string | Uint8Array>): void {
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, name)), { recursive: true });
    writeFileSync(join(dir, name), text);
  }
}

function run(spec: Case, work: string, assets: string): SelectionResult {
  const env: SelectionEnv = { cwd: work, assetsPath: assets };
  const argv = spec.args;
  return spec.kind === "classify"
    ? runClassify(argv, env)
    : spec.kind === "surface"
      ? runSurface(argv, env)
      : runPolicy(argv, env);
}

for (const spec of cases) {
  await test(spec.name, () => {
    const sandbox = mkdtempSync(join(tmpdir(), "selection-parity-"));
    try {
      const home = join(sandbox, "home");
      const work = join(sandbox, "work");
      mkdirSync(home);
      mkdirSync(work);
      const assets = join(home, "assets.yaml");
      if (spec.assets !== undefined) writeFileSync(assets, spec.assets);
      lay(home, spec.home ?? {});
      lay(work, spec.files ?? {});
      if (spec.name.includes("subdirectory"))
        assert.equal(spawnSync("git", ["init", "-q"], { cwd: work }).status, 0);
      for (const [path, target] of Object.entries(spec.links ?? {})) {
        mkdirSync(dirname(join(work, path)), { recursive: true });
        symlinkSync(target, join(work, path));
      }
      const before = [listing(home), listing(work)];
      // The port is pure, so it runs first: the oracle may rewrite files such as a gate index.
      const actual = run(spec, work, assets);
      const expected = spawnSync(orch.file, [...orch.lead, spec.kind, ...spec.args], {
        cwd: work,
        encoding: "utf8",
        env: {
          PATH: process.env.PATH,
          HOME: home,
          AGENT_ORCHESTRATION_ASSETS: assets,
          LANG: "C.UTF-8",
          PYTHONDONTWRITEBYTECODE: "1",
        },
      });
      const after = [listing(home), listing(work)];
      if (spec.defers === true) {
        assert.equal(actual.kind, "defer", spec.name);
        return;
      }
      assert.equal(actual.kind, "handled", JSON.stringify(actual));
      assert.deepEqual(after, before, "the oracle must not write for a handled case");
      assert.equal(actual.stdout, expected.stdout);
      assert.equal(actual.stderr, expected.stderr);
      assert.equal(actual.exitCode, expected.status);
    } finally {
      rmSync(sandbox, { recursive: true, force: true });
    }
  });
}
