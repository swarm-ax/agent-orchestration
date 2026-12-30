import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";

import { guardDefer } from "../../../tooling/parity/write-guard.ts";
import {
  runClassify,
  runPolicy,
  runSurface,
  type SelectionEnv,
  type SelectionResult,
} from "./entry.ts";

// Differential parity: every case runs the real orch.py in a throwaway HOME and the TS port on the
// same fixtures. `handled` cases must match stdout, stderr, exit code and expected ledger writes;
// `defer` cases must hand over to Python before writing.
const root = new URL("../../../../", import.meta.url).pathname;
const skill = join(root, "skills/agent-orchestration");
const oracle = process.env.ORCH_BIN ?? "";
const orch =
  oracle !== ""
    ? { file: oracle, lead: [] as string[] }
    : { file: "python3", lead: ["-I", join(skill, "scripts/orch.py")] };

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
  /** Symbolic links below the temporary HOME: path -> target. */
  homeLinks?: Record<string, string>;
  /** Symbolic links below the working directory: path -> target. */
  links?: Record<string, string>;
  defers?: boolean;
  /** A native refusal gives its own diagnostic and must match Python’s failing exit status. */
  nativeRefusal?: boolean;
  /** A surface approval hold writes one ledger row and its gate index. */
  writesHold?: boolean;
  /** The exit code Python ends a deferred call with. */
  exits?: number;
  /** The harness the oracle runs under. */
  harness?: string;
  /** Text the oracle of a deferred call must print. */
  says?: string;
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

const typedPolicies: [string, string[]][] = [
  [
    "high risk",
    ["- High risk: a/**; b.txt; class:release publishing; source:.agents/orchestration.md"],
  ],
  [
    "high risk long list",
    ["- High risk: " + Array.from({ length: 30 }, (_, at) => `dir${at}/**`).join("; ")],
  ],
  [
    "known failures",
    ["- Known failures: /ETIMEDOUT/ => rerun; /a\\/b.*c+/ => `make x`; /^x\\d\\.$|y/ => rerun"],
  ],
  [
    "choices",
    ["- Merge-queue: on", "- Rebalance: never", "- Worker-self-review: full", "- Report-acks: yes"],
  ],
  ["names", ["- Repo-name: my.repo", "- Owner-language: es-ES"]],
  [
    "maps",
    [
      '- Surface: {"orchestrator_min_hours": 2}',
      '- Refusal: {"retries": 0, "reword_first": true}',
      '- Context: {"refresh_tokens": null, "refresh_percent": 50}',
      '- Usage: {"flag_unapproved_fast": false}',
      '- Board: {"stale_hours": 2}',
    ],
  ],
  ["bad maps", ['- Refusal: {"retries": 1.0}', "- Context: [1]"]],
  [
    "retro",
    [
      '- Retro lanes: {"default": "direct", "src/**": "owner-decision"}',
      '- Retro: {"gate_manual_clear_ratio": 0.5, "max_groups_per_day": 8}',
      "- Retro land: `tool land --ref X`",
      '- Priority: {"default_reach": "skill"}',
      '- Review-options: {"followup_target": "#1", "post_cap_fix_review": "once", "changelog_fragment_dir": "changes"}',
    ],
  ],
];

const policyDiagnostics: [string, string][] = [
  ["missing source", "- High risk: source:src/missing.ts"],
  ["known failures free text", "- Known failures: flaky things"],
  [
    "known failure errors",
    "- Known failures: /a/i => rerun; a => rerun; /x/ => later; /y/ => ` `; // => rerun",
  ],
  ["unterminated regex ending in a backslash", "- Known failures: /a;b => rerun\\"],
  ["high risk free text", "- High risk: anything that touches money"],
  [
    "high risk errors",
    "- High risk: /abs; a/../b; x***; z:q; a[; {a,b}; class:; source:~/x; source:a*b",
  ],
  ["model routing with a catalog", "- Models: ui → family:openai"],
  ["auto-activating risk", "- High risk: class:auto-activating"],
  ["negated glob", "- High risk: a[!b]/**"],
  ["skill version", "- Skill-version: >=0.1.0"],
  ["outdated install", "- Skill-version: >=99.0.0"],
  ["invalid skill version", "- Skill-version: ~1.2.3"],
  ["unknown nested option", '- Supervision: {"child_health": {"enabled": true}}'],
  [
    "unknown options",
    '- Review-options: {"looser": 1}\n- Board: {"state_prefixes": {"later": ["n"]}}',
  ],
  ["duplicate retro key", '- Retro: {"max_groups_per_day": 1, "max_groups_per_day": 2}'],
  ["time zone", '- Ledger: {"daily_timezone": "UTC"}'],
  ["invalid cap fix review", '- Review-options: {"looser": 1, "post_cap_fix_review": true}'],
];

const deferredPolicy: [string, string][] = [
  ["python-only regex", "- Known failures: /(?P<x>a)/ => rerun"],
];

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
  classify("repeated valid flag", [...rubric(1, 1, 1, 1, 1, 1), "--size", "0"], {
    defers: true,
    exits: 0,
    says: "(size 0 + ",
  }),
  ...["配置", "-", "-team settings.yaml"].map((path) =>
    classify("assets named " + path, [...rubric(0, 0, 0, 0, 0, 1), "--assets", path], {
      files: { [path]: prefs("orchestrator:", "  tiers:", "    1: T4") },
    }),
  ),
  policyCase(
    "non-ASCII repo",
    { "señal/.agents/orchestration.md": "- Implement: a\n" },
    {
      args: ["--repo", "señal"],
    },
  ),
  classify("empty harnesses", rubric(0, 0, 0, 0, 0, 0), { assets: "harnesses: {}\n" }),
  classify("non-ASCII digit after a dash", [...rubric(0, 0, 0, 0, 0, 0), "--assets", "-\u0661"], {
    defers: true,
  }),
  classify("dash value naming help", [...rubric(0, 0, 0, 0, 0, 0), "--assets", "-h x"], {
    defers: true,
    exits: 2,
  }),
  classify("Python-only blank", [...rubric(0, 0, 0, 0, 0, 0), "--assets", "\u0085\u001c"], {
    defers: true,
    exits: 1,
  }),
  classify("repeated switch", [...rubric(0, 0, 0, 0, 0, 0), "--full", "--full"]),
  ...["x", "9", ""].map((bad) =>
    classify(`repeated flag after invalid "${bad}"`, ["--size", bad, ...rubric(1, 1, 1, 1, 1, 1)], {
      defers: true,
      exits: 2,
    }),
  ),
  ...[["--assets="], ["--assets", ""], ["--assets= \t"]].map((args) =>
    classify("blank " + JSON.stringify(args), [...rubric(0, 0, 0, 0, 0, 0), ...args], {
      defers: true,
      exits: 1,
    }),
  ),
  classify("dash value", [...rubric(0, 0, 0, 0, 0, 0), "--assets", "-x"], {
    defers: true,
    exits: 2,
  }),
  ...[["--assets="], ["--repo="]].map((args) =>
    policyCase("blank " + args.join(), undefined, { args, exits: 1 }),
  ),
  policyCase("dash value", undefined, { args: ["--assets", "-x"], exits: 2 }),
  surface("blank assets", ["--assets="], { defers: true, exits: 1 }),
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
  surface("decimal asset threshold is invalid", ["--phases", "3", "--approved"], {
    assets: prefs("surface:", "  orchestrator_min_phases: 1.5"),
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
  }),
  surface("malformed Surface policy", [], { files: policy("- Surface: not json") }),
  surface("duplicate Surface policy", [], {
    files: policy("- Surface: {}", "- Surface: {}"),
  }),
  surface("non-UTF-8 policy", [], {
    files: {
      ".agents/orchestration.md": invalid,
    },
  }),
  surface("non-ASCII policy text", ["--phases", "3", "--approved"], {
    files: policy("- Implement: héllo → wörld"),
  }),
  surface("hold records a ledger row", ["--phases", "3"], { writesHold: true }),
  surface("declared same repo", ["--repo", "demo"], { files: policy("- Repo-name: demo") }),
  surface("declared other repo", ["--repo=other", "--approved"], {
    files: policy("- Repo-name: demo"),
  }),
  surface("declared repo case insensitive", ["--repo", "DEMO", "--stacked", "--approved"], {
    files: policy("- Repo-name: demo"),
  }),
  surface("invalid repo name", ["--repo", "bad/name"]),
  ...["demo", "other"].flatMap((repo) =>
    [0, 3].flatMap((phases) =>
      [false, true].map((no) =>
        surface(
          `repo matrix ${repo} ${phases} ${no}`,
          [
            "--repo",
            repo,
            "--phases",
            String(phases),
            "--approved",
            ...(no ? ["--no-conversations"] : []),
          ],
          { files: policy("- Repo-name: demo") },
        ),
      ),
    ),
  ),
  surface("other repo disabled in preferences", ["--repo", "other"], {
    files: policy("- Repo-name: demo"),
    assets: prefs("surface:", "  orchestrator_on_other_repo: false"),
  }),
  surface("other repo disabled by policy", ["--repo", "other"], {
    files: policy("- Repo-name: demo", '- Surface: {"orchestrator_on_other_repo": false}'),
  }),
  surface("repo owner precedence", ["--repo", "other", "--owner-steers", "--approved", "--full"], {
    files: policy("- Repo-name: demo"),
  }),
  surface("repo alias matches current", ["--repo", "old", "--approved"], {
    files: policy("- Repo-name: demo"),
    assets: prefs("ledger:", "  repo_aliases:", "    old: demo"),
  }),
  surface("current is alias for repo", ["--repo", "demo", "--approved"], {
    files: policy("- Repo-name: old"),
    assets: prefs("ledger:", "  repo_aliases:", "    old: demo"),
  }),
  surface("repo alias chain matches current", ["--repo", "a", "--approved"], {
    files: policy("- Repo-name: c"),
    assets: prefs("ledger:", "  repo_aliases:", "    a: b", "    b: c"),
  }),
  surface("repo alias cycle matches current", ["--repo", "b", "--approved"], {
    files: policy("- Repo-name: a"),
    assets: prefs("ledger:", "  repo_aliases:", "    a: b", "    b: a"),
  }),
  surface("repo alias resolves to different repo", ["--repo", "old-other", "--approved"], {
    files: policy("- Repo-name: demo"),
    assets: prefs("ledger:", "  repo_aliases:", "    old-other: other"),
  }),
  surface("repo alias case-insensitive match", ["--repo", "OLD", "--approved"], {
    files: policy("- Repo-name: Demo"),
    assets: prefs("ledger:", "  repo_aliases:", "    Old: demo"),
  }),
  surface("repo alias invalid target ignored", ["--repo", "old", "--approved"], {
    files: policy("- Repo-name: demo"),
    assets: prefs(
      "ledger:",
      "  repo_aliases:",
      '    old: "."',
      '    "": demo',
      "    bad: 123",
      "    empty: null",
    ),
  }),
  surface(
    "repo alias float target named like surface threshold stays numeric",
    ["--repo", "orchestrator_min_hours", "--approved"],
    {
      files: policy("- Repo-name: 1.0"),
      assets: prefs("ledger:", "  repo_aliases:", "    orchestrator_min_hours: 1.0"),
    },
  ),
  surface("ignores a non-mapping repo alias preference", ["--repo", "old", "--approved"], {
    files: policy("- Repo-name: demo"),
    assets: prefs("ledger:", "  repo_aliases: not-a-map"),
  }),
  surface("repo alias uses full Unicode case folding", ["--repo", "STRASSE", "--approved"], {
    files: policy("- Repo-name: café"),
    assets: prefs("ledger:", "  repo_aliases:", "    Straße: café"),
  }),
  surface(
    "Unicode --repo validates against Python's word grammar",
    ["--repo", "CAFÉ", "--approved"],
    {
      files: policy("- Repo-name: café"),
    },
  ),
  surface("harness overlays affect thresholds and the approval preference", ["--phases", "2"], {
    harness: "t3",
    assets:
      prefs("new_conversations: ask") +
      "harnesses:\n  t3:\n    preferences:\n      new_conversations: allow\n" +
      "      surface:\n        orchestrator_min_phases: 2\n",
  }),
  surface(
    "surface preserves a symlink followed by a parent segment",
    ["--assets", "link/../assets.yaml", "--phases", "3"],
    {
      files: { "target/child/keep": "", "target/assets.yaml": prefs("new_conversations: allow") },
      links: { link: "target/child" },
    },
  ),
  surface("invalid Unicode --repo", ["--repo", "café/β"], { nativeRefusal: true }),
  surface("repo hold records a ledger row", ["--repo", "other"], {
    files: policy("- Repo-name: demo"),
    writesHold: true,
  }),
  surface("repo ledger symlink defers", ["--repo", "demo"], {
    files: policy("- Repo-name: demo"),
    homeLinks: { "ledger.jsonl": "other-ledger" },
    home: { "other-ledger.gates.json": "{}" },
    defers: true,
  }),
  surface("repo comparison", ["--repo", "other", "--approved"]),
  surface("conversations denied by policy", ["--phases", "3", "--approved"], {
    files: policy("- Conversations: ask"),
    assets: prefs("new_conversations: allow"),
  }),
  surface("nan hours", ["--expected-hours", "nan"]),
  surface("negative zero hours", ["--expected-hours", "-0"]),
  surface("negative one hour", ["--expected-hours", "-1"]),
  surface("negative fractional hours", ["--expected-hours=-0.5"]),
  surface("minus-word hours", ["--expected-hours", "-abc"], { defers: true }),
  surface("minus-nan hours", ["--expected-hours", "-nan"], { defers: true }),
  surface("minus-inf hours", ["--expected-hours", "-inf"], { defers: true }),
  surface("empty phases", ["--phases="], { defers: true }),
  surface("empty children", ["--children="], { defers: true }),
  surface("empty expected hours", ["--expected-hours="], { nativeRefusal: true }),
  surface("dangling policy link", ["--phases", "3", "--approved"], {
    links: { ".agents/orchestration.md": "missing.md" },
  }),
  surface("dangling AGENTS.md link", [], { links: { "AGENTS.md": "missing.md" } }),
  surface("agents path is a file", [], { files: { ".agents": "not a directory\n" } }),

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
    policy("- Implement: first", "  continued here", "    and here"),
  ),
  policyCase("headings reset continuation", policy("- Implement: a", "## Notes", "- Land: b")),
  policyCase("preamble text before bullets is ignored", {
    ".agents/orchestration.md": "Intro prose\n\n- Implement: a\n",
  }),
  policyCase(
    "invalid UTF-8 needs Python",
    {
      ".agents/orchestration.md": invalid,
    },
    { defers: true, exits: 0, says: "\ufffd" },
  ),
  policyCase(
    "CRLF and BOM need Python",
    {
      ".agents/orchestration.md": "\ufeff- Implement: a\r\n- Land: b\r\n",
    },
    { defers: true, exits: 0, says: "Land: b" },
  ),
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
  // Diagnostics and typed fields; `defers` marks what only Python can reproduce.
  policyCase(
    "typed fields",
    policy("- Skill-version: >=0.1.0", "- High risk: a/**", "- Models: ui → family:openai"),
  ),
  policyCase("emphasised key markup", policy("- **Implement**: a")),
  policyCase("fenced block", {
    ".agents/orchestration.md": "```\n- Implement: a\n```\n- Land: b\n",
  }),
  policyCase("unknown key", policy("- Implement: a", "- Frobnicate: b")),
  policyCase("nested bullet", policy("- Implement: a", "  - nested: b")),
  policyCase("plus bullet", policy("+ Land: c")),
  policyCase("bullet without a colon", policy("- not a key value")),
  policyCase("stray text after a bullet", policy("- Implement: a", "", "stray text")),
  policyCase("duplicate key", policy("- Implement: a", "- Implement: b")),
  policyCase("empty value", policy("- Land:")),
  policyCase("invalid Surface", policy('- Surface: {"orchestrator_on_stacked": 3}')),
  policyCase("unknown Surface option", policy('- Surface: {"nope": 1}')),
  policyCase("agents section", { "AGENTS.md": "# A\n\n## Orchestration\n- Implement: a\n" }),
  policyCase("retro settings", policy('- Retro lanes: {"default": "direct"}')),
  policyCase("review gate settings", policy("- Review-options: {}")),
  policyCase("check mode", policy("- Implement: a"), {
    args: ["--repo", ".", "--check"],
  }),
  policyCase("review required mode", policy("- Implement: a"), {
    args: ["--repo", ".", "--review-required", "yes"],
  }),
  policyCase("repo directory missing", undefined, { args: ["--repo", "absent"], defers: true }),
  surface("Unicode digits and whitespace in hours", [
    "--expected-hours",
    "\u00a0٤.٥\t",
    "--approved",
  ]),
  surface("decimal hours", ["--expected-hours", "4.5", "--approved"]),
  surface("exponent hours", ["--expected-hours", "4e0", "--approved"]),
  surface("underscored hours", ["--expected-hours", "1_0.0", "--approved"]),
  surface("padded dot hours", ["--expected-hours", " .5 "]),
  surface("infinite hours", ["--expected-hours", "inf"]),
  surface("overflowing hours", ["--expected-hours", "1e999"]),
  surface("word hours", ["--expected-hours", "soon"], { nativeRefusal: true }),
  surface("trailing underscore hours", ["--expected-hours", "1_"], { nativeRefusal: true }),
  surface("exponent after dash", ["--expected-hours", "-1e3"], { defers: true }),
  surface("float Surface count", [], {
    files: policy('- Surface: {"orchestrator_min_phases": 3.0}'),
  }),
  // F1-F8 of the #1648 review; a `defers` case must never be answered by the port.
  ...["NaN", "-Infinity", "-NaN", "Infinity", '{"orchestrator_min_phases": Infinity}'].map((raw) =>
    surface("F3 non-finite " + raw, ["--stacked", "--approved"], {
      files: policy("- Surface: " + raw),
    }),
  ),
  ...["-inf", "invalid"].map((bad) =>
    surface(
      "F2 repeated hours " + bad,
      ["--expected-hours", bad, "--expected-hours", "4", "--approved"],
      {
        defers: true,
      },
    ),
  ),
  surface("F2 repeated hours after", ["--expected-hours", "1", "--expected-hours", "-inf"], {
    defers: true,
  }),
  policyCase(
    "F3 float wrapper key",
    policy('- Retro: {"gate_manual_clear_ratio": {"\\u0000float": 1}}'),
    {
      defers: true,
    },
  ),
  ...[
    '- Context: {"refresh_tokens": N}',
    '- Refusal: {"max_families": N}',
    '- Review-options: {"max_rounds": N}',
    '- Retro: {"gate_min_resolved": N}',
    '- Retro: {"max_groups_per_day": N}',
    '- Refusal: {"retries": N}',
  ].flatMap((line) =>
    ["2147483647", "2147483648"].map((n) => {
      const overflow = n === "2147483648";
      const spec = policyCase(`F4 ${line} ${n}`, policy(line.replace("N", n)));
      if (overflow && line.startsWith("- Review-options:"))
        return { ...spec, exits: 1, says: "error: Review-options: invalid value" };
      if (overflow && line.startsWith("- Retro:"))
        return { ...spec, exits: 1, says: "action: fix the retro policy" };
      return spec;
    }),
  ),
  ...['"\u00a0"', '" "', '"a\\n"'].map((raw) =>
    policyCase(
      "F5 followup " + raw,
      policy(`- Review-options: {"followup_target": ${raw}}`),
      raw === '"\u00a0"' ? { defers: true } : { exits: 1 },
    ),
  ),
  ...['"one\\n/two"', '"one\\n"', '"one\\n/"'].map((raw) =>
    policyCase(
      "F5 directory " + raw,
      policy(`- Review-options: {"changelog_fragment_dir": ${raw}}`),
    ),
  ),
  ...['" default"', '""', '"a "', '"a\\u0001b"', '"a;b"'].map((key) =>
    policyCase("F6 lane key " + key, policy(`- Retro lanes: {${key}: "direct"}`), {
      ...(key.includes("\\u") && { defers: true }),
    }),
  ),
  policyCase("F7 source starting with dots", {
    ...policy("- High risk: source:..example"),
    "..example": "x\n",
  }),
  ...[
    ["double", 'surface:\n    "orchestrator_min_phases": 2.0'],
    ["single", "surface:\n    'orchestrator_min_phases': 2.0"],
    ["flow double", 'surface: {"orchestrator_min_phases": 2.0}'],
    ["flow single", "surface: {'orchestrator_min_phases' : 2.0}"],
    ["signed", "surface:\n    orchestrator_min_phases: +2.0"],
  ].map(([name, yaml]) =>
    surface("F8 " + name + " quoted float", ["--phases", "2", "--approved"], {
      assets: `preferences:\n  ${yaml}\n`,
    }),
  ),
  ...["2.0", "1e0", "0.0"].map((raw) =>
    surface("F3 float Surface root " + raw, ["--stacked", "--approved"], {
      files: policy("- Surface: " + raw),
    }),
  ),
  ...[
    ["trailing U+00A0", "orchestrator_min_phases: 2.0\u00a0"],
    ["trailing U+2028", "orchestrator_min_phases: 2.0\u2028"],
    ["leading U+00A0", "orchestrator_min_phases: \u00a02.0"],
  ].map(([name, line]) =>
    surface("F8 " + name, ["--phases", "2", "--approved"], {
      assets: prefs("surface:", "  " + line),
      defers: true,
    }),
  ),
  ...[
    ["between entries", "\n    orchestrator_min_phases: 2.0\r    orchestrator_min_hours: 4\n"],
    ["as every line end", "\r    orchestrator_min_phases: 2.0\r    orchestrator_min_hours: 4\r"],
  ].map(([name, rest]) =>
    surface("F8 bare CR " + name, ["--phases", "2", "--approved"], {
      assets: "preferences:\n  surface:" + rest,
      defers: true,
    }),
  ),
  policyCase("F11 repeated review-required", policy("- Publish-mode: queue-on-publish"), {
    args: ["--repo", ".", "--review-required", "bogus", "--review-required=yes"],
    exits: 2,
  }),
  surface("F8 anchored threshold defers", ["--phases", "2", "--approved"], {
    assets: prefs("x: &two 2.0", "surface:", "  orchestrator_min_phases: *two"),
    defers: true,
  }),
  surface("unknown Surface option is ignored", ["--phases", "3", "--approved"], {
    files: policy('- Surface: {"nope": 1.5, "orchestrator_min_phases": 3}'),
  }),
  surface("policy diagnostics are silent", ["--phases", "3", "--approved"], {
    files: policy("- Implement: a", "- Frobnicate: b", "- Land:"),
  }),
  surface("duplicate Conversations denies", ["--phases", "3"], {
    assets: prefs("new_conversations: allow"),
    files: policy("- Conversations: allow", "- Conversations: allow"),
    writesHold: true,
  }),
  surface("float threshold forms", ["--phases", "3", "--approved"], {
    assets: prefs(
      "surface:",
      "  orchestrator_min_phases: 9.0  # float",
      "  orchestrator_min_hours: 1.5",
    ),
  }),
  classify("harness overlay", rubric(0, 0, 0, 0, 0, 1), {
    assets:
      "harnesses:\n  t3:\n    preferences:\n      orchestrator:\n        tiers:\n          1: T4\n",
    defers: true,
    harness: "t3",
    says: "orchestrator: T4",
  }),
  ...[
    classify("duplicate provider ids", rubric(0, 0, 0, 0, 0, 0)),
    policyCase("duplicate provider ids", policy("- Implement: a")),
    surface("duplicate provider ids", ["--phases", "3", "--approved"]),
  ].map((spec) => ({
    ...spec,
    assets: "providers:\n- id: a\n- id: A\n",
    defers: true,
    exits: 1,
  })),
  classify("float threshold in assets", rubric(0, 0, 0, 0, 0, 0), {
    assets: prefs("surface:", "  orchestrator_min_phases: 2.0"),
  }),
  ...typedPolicies.flatMap(([name, lines]) => [
    policyCase(name, policy(...lines)),
    policyCase(name + " (full)", policy(...lines), { args: ["--repo", ".", "--full"] }),
  ]),
  ...policyDiagnostics.map(([name, line]) => policyCase(name, policy(line))),
  policyCase("invalid retro", policy('- Retro: {"max_groups_per_day": 0}'), {
    exits: 1,
    says: "action: fix the retro policy",
  }),
  ...deferredPolicy.map(([name, line]) => policyCase(name, policy(line), { defers: true })),
  policyCase("source file exists", {
    ...policy("- High risk: source:src/a.ts"),
    "src/a.ts": "x\n",
  }),
  policyCase("outdated install with a project lock", {
    ...policy("- Skill-version: >=99.0.0", "- Frob: x", '- Release: {"later": 1}'),
    "skills-lock.json": '{"skills":{"agent-orchestration":{}}}',
  }),
  policyCase(
    "outdated install at a context check",
    policy("- Skill-version: >=99.0.0", '- Context: {"later": 1}'),
    { args: ["--repo", ".", "--context-tokens", "5"] },
  ),
  policyCase("review required with default", policy("- Land: queue"), {
    args: ["--repo", ".", "--review-required", "no"],
  }),
  policyCase(
    "review required overrides queue-on-publish",
    policy("- Publish-mode: queue-on-publish"),
    {
      args: ["--repo", ".", "--review-required=yes"],
    },
  ),
  policyCase("review required with errors", policy("- Frobnicate: b"), {
    args: ["--repo", ".", "--review-required", "yes"],
  }),
  policyCase("review required without policy", undefined, {
    args: ["--repo", ".", "--review-required", "no"],
  }),
  policyCase("check without policy", undefined, { args: ["--repo", ".", "--check"] }),
  policyCase("check with a link", policy("- Implement: [x](missing.md)"), {
    args: ["--repo", ".", "--check"],
  }),
  policyCase("invalid publish mode", policy("- Publish-mode: now")),
  policyCase("context tokens", policy("- Land: queue"), {
    args: ["--repo", ".", "--context-tokens", "5"],
  }),
  ...[
    "ui → family:anthropic (owner preference)",
    "ui -> family:OPENAI (nested (note)); tests → family:other",
  ].map((value) =>
    policyCase("context with models " + value, policy("- Models: " + value), {
      args: ["--repo", ".", "--context-tokens", "5"],
    }),
  ),
  ...[
    "→ family:openai",
    "ui → family:!",
    "ui → family:openai (unbalanced",
    "ui → family:openai trailing",
    "ui → other",
    "ui → family:openai ([a](b))",
  ].map((value) =>
    policyCase("context passes over models " + value, policy("- Models: " + value), {
      args: ["--repo", ".", "--context-tokens", "5"],
      exits: 0,
    }),
  ),
  policyCase("unknown models family with catalog", policy("- Models: ui → family:unknown_family"), {
    args: ["--repo", ".", "--check"],
    exits: 1,
    says: "unknown family",
  }),
  policyCase("model note link with check", policy("- Models: ui → family:openai ([a](missing))"), {
    args: ["--repo", ".", "--check"],
    exits: 1,
  }),
  policyCase("repo is a file", { file: "x\n" }, { args: ["--repo", "file"], defers: true }),
];

function snapshot(dir: string, compareContents: boolean): string[] {
  const names = readdirSync(dir, { recursive: true, encoding: "utf8" }).sort();
  if (!compareContents) return names;
  return names.map((name) => {
    const path = join(dir, name);
    const info = lstatSync(path, { bigint: true });
    const data = info.isFile()
      ? readFileSync(path, "base64")
      : info.isSymbolicLink()
        ? readlinkSync(path)
        : "";
    return JSON.stringify([name, String(info.mode), String(info.mtimeNs), data]);
  });
}

function lay(dir: string, files: Record<string, string | Uint8Array>): void {
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, name)), { recursive: true });
    writeFileSync(join(dir, name), text);
  }
}

function takeHold(home: string): { row: Record<string, unknown>; index: string } {
  const ledger = join(home, "ledger.jsonl");
  const indexPath = ledger + ".gates.json";
  const row = JSON.parse(readFileSync(ledger, "utf8")) as Record<string, unknown>;
  assert.equal(row.reason, "conversation-approval");
  // Each execution generates its own idempotency key.
  assert.equal(typeof row.idempotency_key, "string");
  delete row.idempotency_key;
  const index = readFileSync(indexPath, "utf8");
  rmSync(ledger);
  rmSync(indexPath);
  // Clear the SQLite locks along with the ledger so the oracle starts from the same state.
  rmSync(indexPath + ".lock.sqlite", { force: true });
  rmSync(ledger + ".write.lock.sqlite", { force: true });
  return { row, index };
}

function run(
  spec: Case,
  argv: string[],
  work: string,
  assets: string,
  processEnv: NodeJS.ProcessEnv,
): SelectionResult {
  const env: SelectionEnv = { cwd: work, assetsPath: assets };
  return spec.kind === "classify"
    ? runClassify(argv, env)
    : spec.kind === "surface"
      ? runSurface(argv, { ...env, env: processEnv })
      : runPolicy(argv, { ...env, env: processEnv });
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
      for (const [path, target] of Object.entries(spec.homeLinks ?? {})) {
        mkdirSync(dirname(join(home, path)), { recursive: true });
        symlinkSync(target, join(home, path));
      }
      for (const [path, target] of Object.entries(spec.links ?? {})) {
        mkdirSync(dirname(join(work, path)), { recursive: true });
        symlinkSync(target, join(work, path));
      }
      const env = {
        PATH: process.env.PATH,
        HOME: home,
        AGENT_ORCHESTRATION_ASSETS: assets,
        AO_HOST_ID: "selection-parity",
        LANG: "C.UTF-8",
        PYTHONDONTWRITEBYTECODE: "1",
        AGENT_ORCHESTRATION_HARNESS: spec.harness,
      };
      const writesHold = spec.writesHold === true;
      const args = writesHold ? [...spec.args, "--now", "2026-10-01T12:00:00+00:00"] : spec.args;
      const state = () => [home, work].map((dir) => snapshot(dir, spec.kind !== "classify"));
      const before = state();
      const actual = guardDefer([spec.kind, ...args], () => run(spec, args, work, assets, env));
      const actualHold = writesHold ? takeHold(home) : undefined;
      if (spec.kind !== "classify")
        assert.deepEqual(state(), before, "native command made unexpected writes");
      const expected = spawnSync(orch.file, [...orch.lead, spec.kind, ...args], {
        cwd: work,
        encoding: "utf8",
        env,
      });
      assert.ifError(expected.error);
      if (spec.exits !== undefined) assert.equal(expected.status, spec.exits, expected.stderr);
      if (spec.says !== undefined) assert.ok(expected.stdout.includes(spec.says), expected.stdout);
      if (spec.defers === true) {
        assert.equal(actual.kind, "defer", spec.name);
        return;
      }
      assert.equal(actual.kind, "handled", JSON.stringify(actual));
      assert.equal(actual.exitCode, expected.status);
      if (spec.nativeRefusal === true) {
        assert.ok((expected.status ?? 0) > 0, "Python must refuse the same arguments");
        const lines = (actual.stdout + actual.stderr).split("\n");
        for (const prefix of ["error: ", "action: "])
          assert.ok(lines.some((line) => line.startsWith(prefix) && line.length > prefix.length));
      } else {
        assert.equal(actual.stdout, expected.stdout);
        assert.equal(actual.stderr, expected.stderr);
      }
      if (writesHold) assert.deepEqual(actualHold, takeHold(home), "surface hold differs");
      assert.deepEqual(state(), before, "oracle made unexpected writes");
    } finally {
      rmSync(sandbox, { recursive: true, force: true });
    }
  });
}

// This repository's own policy.
for (const full of [[], ["--full"]]) {
  await test("policy of this repository " + full.join(), () => {
    const sandbox = mkdtempSync(join(tmpdir(), "selection-parity-"));
    try {
      const assets = join(sandbox, "assets.yaml");
      const env = { PATH: process.env.PATH, HOME: sandbox, AGENT_ORCHESTRATION_ASSETS: assets };
      for (const args of [full, ["--review-required", "yes", ...full]]) {
        const actual = runPolicy(["--repo", root, ...args], { cwd: sandbox, assetsPath: assets });
        compare("policy", ["--repo", root, ...args], sandbox, env, actual);
      }
      const surfaced = runSurface(["--phases", "3", "--approved", ...full], {
        cwd: root,
        assetsPath: assets,
      });
      compare("surface", ["--phases", "3", "--approved", ...full], root, env, surfaced);
    } finally {
      rmSync(sandbox, { recursive: true, force: true });
    }
  });
}

function compare(
  kind: string,
  args: string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
  actual: SelectionResult,
): void {
  const expected = spawnSync(orch.file, [...orch.lead, kind, ...args], {
    cwd,
    encoding: "utf8",
    env: { ...env, LANG: "C.UTF-8", PYTHONDONTWRITEBYTECODE: "1" },
  });
  assert.equal(actual.kind, "handled", JSON.stringify(actual));
  assert.deepEqual(
    [actual.stdout, actual.stderr, actual.exitCode],
    [expected.stdout, expected.stderr, expected.status],
    args.join(" "),
  );
}
