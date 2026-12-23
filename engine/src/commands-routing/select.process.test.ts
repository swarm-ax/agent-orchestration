import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";

import { dispatchSliceA } from "../slice-router/entry.ts";

// Differential parity of the `select` ranking: every case runs the real orch.py and the port on the
// same files. A ranked case must match stdout, stderr and exit code and write nothing; a deferred
// case must hand over to Python, whatever Python then does.
const root = new URL("../../../", import.meta.url).pathname;
const orch = join(root, "skills/agent-orchestration/scripts/orch.py");

type Case = {
  name: string;
  args: string[];
  /** assets.yaml text. */
  assets: string;
  /** More files below the assets directory, and below the working directory. */
  home?: Record<string, string>;
  files?: Record<string, string>;
  links?: Record<string, string>;
  git?: boolean;
  assetsAt?: string;
  env?: Record<string, string>;
  /** Files of a second git repository beside the working directory, at `../repo`. */
  repo?: Record<string, string>;
  /** Working directory, appended to `work` as written. */
  cwd?: string;
  /** What the real Python says where the port must defer. */
  python?: string;
};

const offers = "claude:claude-opus-5-5,claude:claude-sonnet-5-5,codex:gpt-6-2-sol";
const work = (complexity: string, risk: string, ...more: string[]): string[] => [
  "--available",
  offers,
  "--complexity",
  complexity,
  "--risk",
  risk,
  ...more,
];
const reviewerOf = (implementer: string, risk = "low", complexity = "standard"): string[] =>
  work(complexity, risk, "--implementer", implementer);
const offering = (pairs: string, ...more: string[]): string[] => [
  "--available",
  pairs,
  "--complexity",
  "standard",
  "--risk",
  "low",
  ...more,
];

const pool = (id: string, ...lines: string[]): string =>
  [`  - id: ${id}`, "    status: ok", ...lines.map((line) => "    " + line)].join("\n");
const assets = (...rows: string[]): string => ["version: 1", "providers:", ...rows, ""].join("\n");
const plain = assets(pool("claude"), pool("codex"));
const past = "2001-01-01T00:00:00+00:00";
const future = "2099-01-01T00:00:00+00:00";
const exhausted = (until: string): string =>
  ["  - id: claude", "    status: exhausted", "    exhausted_until: " + until, pool("codex")].join(
    "\n",
  );
const group = (...lines: string[]): string =>
  assets(
    pool(
      "claude",
      "groups:",
      "  - name: big",
      "    models: [claude-opus-5-5]",
      ...lines.map((line) => "    " + line),
    ),
    pool("codex"),
  );
const policyText = [
  "# Orchestration policy",
  "",
  "- Review: cross-family",
  "- High risk: src/**",
  "- Models: claude-opus-5-5",
  "- Review-options: nonsense",
  "- Skill-version: 99.0.0",
  "",
].join("\n");
const local = [
  "models:",
  "  - id: local-next",
  "    family: zeta",
  "    cost: normal",
  "    rating: rated",
  "    scores: {low: 41, medium: 52.5}",
  "    replaces: gpt-6-2-sol",
  "",
].join("\n");

const ranked: Case[] = [
  { name: "implementer", args: work("standard", "low"), assets: plain },
  { name: "no pools configured", args: work("trivial", "low"), assets: "version: 1\n" },
  { name: "implementer high risk", args: work("standard", "high"), assets: plain },
  {
    name: "explicit implementer",
    args: work("hard", "low", "--role", "implementer"),
    assets: plain,
  },
  { name: "reviewer of another family", args: reviewerOf("claude-opus-5-5"), assets: plain },
  {
    name: "explicit reviewer prints the report contract",
    args: [...reviewerOf("gpt-6-2-sol"), "--role", "reviewer"],
    assets: plain,
  },
  {
    name: "implementer spelled with route and effort",
    args: reviewerOf("claude/claude-opus-5-5 @ high"),
    assets: plain,
  },
  {
    name: "status low and pool policies",
    args: work("hard", "medium"),
    assets: assets(
      "  - id: claude\n    status: low\n    policy: spend-first",
      pool("codex", "policy: ending"),
    ),
  },
  {
    name: "exhausted pool is noted",
    args: work("standard", "low"),
    assets: assets(exhausted(future)),
  },
  {
    name: "expired exhaustion is noted",
    args: work("standard", "low"),
    assets: assets(exhausted(past)),
  },
  { name: "exhausted group", args: work("standard", "low"), assets: group("status: exhausted") },
  {
    name: "locked model",
    args: work("standard", "low"),
    assets: group("exhausted_models:", `  claude-opus-5-5: ${future}`),
  },
  {
    name: "expired lock",
    args: work("standard", "low"),
    assets: group("exhausted_models:", `  claude-opus-5-5: ${past}`),
  },
  {
    name: "avoided model",
    args: work("standard", "low"),
    assets: plain + "preferences:\n  models:\n    avoid: [gpt-6-2-sol]\n",
  },
  {
    name: "group name keeps its spaces",
    args: work("standard", "low"),
    assets: assets(
      pool(
        "claude",
        "groups:",
        '  - name: " padded "',
        "    models: [claude-opus-5-5]",
        "    status: exhausted",
      ),
      pool("codex"),
    ),
  },
  {
    name: "offer with a spaced colon",
    args: offering("x: nope,codex:gpt-6-2-sol"),
    assets: plain,
  },
  {
    name: "policy that is a directory below the checkout root",
    args: work("standard", "low"),
    assets: plain,
    files: { "pkg/AGENTS.md/x": "" },
    cwd: "pkg",
    git: true,
  },
  {
    name: "avoided pool and pay-per-use",
    args: offering("claude:claude-opus-5-5,codex:gpt-6-2-sol,other:gpt-6-1-terra"),
    assets:
      assets(pool("claude", "policy: avoid"), pool("codex"), pool("other", "pay_per_use: true")) +
      "preferences:\n  pay_per_use: ask\n",
  },
  {
    name: "emergency, unrated and unlisted offers",
    args: offering("x:gpt-6-3-astra,x:claude-fable-5-2,x:nope,codex:gpt-6-2-sol,x:gpt-oss-120b"),
    assets: plain,
  },
  {
    name: "tier floors and unrated efforts",
    args: offering("x:gpt-oss-120b,codex:gpt-6-2-sol"),
    assets: plain + "preferences:\n  tier_floors: {T2: 50}\n  below_tier: wait\n",
  },
  {
    name: "comments and flow mappings",
    args: work("standard", "low"),
    assets: "# pools\nversion: 1 # one\nproviders:\n  - {id: claude, status: ok}\n",
  },
  {
    name: "repo policy does not change the ranking",
    args: work("standard", "high"),
    assets: plain,
    files: { ".agents/orchestration.md": policyText, "AGENTS.md": "# Agents\n" },
    git: true,
  },
  {
    name: "harness markers",
    args: reviewerOf("claude-opus-5-5"),
    assets: plain,
    env: { T3CODE_THREAD_ID: "thread-1", CLAUDECODE: "1" },
  },
  {
    name: "plans without a ref",
    args: work("standard", "low"),
    assets: plain,
    home: { "plans/a.md": "# a\n" },
  },
];

const deferred: Case[] = [
  ...["", " ", "\t", "\u00a0"].map((blank) => ({
    name: `blank avoided model ${JSON.stringify(blank)}`,
    args: work("standard", "low"),
    assets: plain + `preferences:\n  models:\n    avoid: ["${blank}"]\n`,
    python: "preferences.models.avoid",
  })),
  {
    name: "blank group model",
    args: work("standard", "low"),
    assets: assets(pool("claude", "groups:", "  - name: big", '    models: [" "]'), pool("codex")),
  },
  {
    name: "GIT_DIR names a checkout with an unreadable policy",
    args: work("standard", "low"),
    assets: plain,
    repo: { "AGENTS.md/x": "" },
    env: { GIT_DIR: "../repo/.git", GIT_WORK_TREE: "../repo" },
    python: "repair the policy",
  },
  {
    name: "cwd climbs out of a symlink",
    args: work("standard", "low"),
    assets: plain,
    repo: { "AGENTS.md/x": "", "sub/x": "" },
    links: { "../work/link": "../repo/sub" },
    cwd: "link/..",
    python: "repair the policy",
  },
  {
    name: "local scores past the integer cap",
    args: offering("x:local-a,x:local-b"),
    assets: plain,
    home: {
      "catalog.local.yaml": [
        "models:",
        ...["a", "b"].flatMap((id, at) => [
          `  - id: local-${id}`,
          "    family: zeta",
          "    cost: cheap",
          "    rating: rated",
          `    scores: {low: ${["9007199254740993", "9007199254740992"][at]}}`,
        ]),
        "",
      ].join("\n"),
    },
    python: "x/local-b @ low",
  },
  {
    name: "local successor breaks a tie",
    args: offering("codex:gpt-6-2-sol,codex:local-next"),
    assets: plain,
    home: { "catalog.local.yaml": local },
  },
  {
    name: "reserve pool is noted as unpaced",
    args: work("trivial", "low"),
    assets: assets(pool("claude", "policy: preserve"), pool("codex", "policy: preserve")),
  },
  {
    name: "degraded below the tier",
    args: reviewerOf("claude-opus-5-5", "high", "hard"),
    assets: assets(pool("claude", "efforts: [low]"), pool("codex", "efforts: [low, medium]")),
  },
  {
    name: "same model, fresh context",
    args: offering("claude:claude-opus-5-5", "--implementer", "claude-opus-5-5"),
    assets: plain,
  },
  {
    name: "same family, different model",
    args: offering("claude:claude-sonnet-5-5", "--implementer", "claude-opus-5-5"),
    assets: plain,
  },
  { name: "unknown implementer", args: reviewerOf("nobody-9"), assets: plain },
  {
    name: "empty ledger",
    args: work("standard", "low"),
    assets: plain,
    home: { "ledger.jsonl": "" },
  },
  {
    name: "split ledger part",
    args: work("standard", "low"),
    assets: plain,
    home: { "ledger.usage.jsonl": "" },
  },
  {
    name: "dangling ledger",
    args: work("standard", "low"),
    assets: plain,
    links: { "ledger.jsonl": "x" },
  },
  { name: "a refusal with assets", args: ["--available", offers], assets: plain },
  { name: "empty offers with assets", args: ["--available", ","], assets: plain },
  {
    name: "orchestrator ladder",
    args: ["--available", offers, "--role", "orchestrator", "--coordination", "1"],
    assets: plain,
  },
  { name: "ignored coordination", args: work("hard", "low", "--coordination", "1"), assets: plain },
  { name: "recording flags", args: work("standard", "low", "--ref", "PR-1"), assets: plain },
  { name: "run id", args: work("standard", "low", "--run-id", "auto"), assets: plain },
  { name: "nothing meets the tier", args: offering("x:nope"), assets: plain },
  {
    name: "high risk review may wait",
    args: reviewerOf("claude-opus-5-5", "high"),
    assets: assets(pool("claude", "efforts: [low]"), "  - id: codex\n    status: exhausted"),
  },
  {
    name: "reserve beside an exhausted pool",
    args: work("standard", "low"),
    assets: assets(pool("claude", "policy: preserve"), "  - id: codex\n    status: exhausted"),
  },
  {
    name: "two routes to one model",
    args: offering("a:gpt-6-2-sol,a:openai/gpt-6-2-sol"),
    assets: plain,
  },
  { name: "unknown key", args: work("standard", "low"), assets: plain + "harnesses: {}\n" },
  {
    name: "quota windows",
    args: work("standard", "low"),
    assets: assets(pool("claude", `resets_at: ${future}`)),
  },
  {
    name: "provider aliases",
    args: work("standard", "low"),
    assets: assets(pool("claude", "aliases: [c]")),
  },
  { name: "repeated key", args: work("standard", "low"), assets: plain + "version: 1\n" },
  {
    name: "repeated flow key",
    args: work("standard", "low"),
    assets: "version: 1\nproviders:\n  - {id: claude, status: exhausted, status: ok}\n",
  },
  {
    name: "repeated pool",
    args: work("standard", "low"),
    assets: assets(pool("claude"), pool("Claude")),
  },
  {
    name: "repeated effort",
    args: work("standard", "low"),
    assets: assets(pool("claude", "efforts: [low, low]")),
  },
  { name: "anchor", args: work("standard", "low"), assets: "version: &v 1\n" },
  { name: "carriage return", args: work("standard", "low"), assets: "version: 1\r\n" },
  { name: "non-ASCII comment", args: work("standard", "low"), assets: plain + "# caf\u00e9\n" },
  { name: "decimal version", args: work("standard", "low"), assets: "version: 1.0\n" },
  {
    name: "floor past the integer cap",
    args: work("standard", "low"),
    assets: plain + "preferences:\n  tier_floors: {T1: 2147483648}\n",
  },
  {
    name: "date-only exhaustion",
    args: work("standard", "low"),
    assets: assets(exhausted("2099-01-01")),
  },
  {
    name: "preferred family",
    args: work("standard", "low"),
    assets: plain + "preferences:\n  implementer_family: anthropic\n",
  },
  {
    name: "assets path with ..",
    args: work("standard", "low"),
    assets: plain,
    assetsAt: "../home/assets.yaml",
  },
  {
    name: "assets path with a slash",
    args: work("standard", "low"),
    assets: plain,
    assetsAt: "assets.yaml/",
  },
  {
    name: "unreadable repo policy",
    args: work("standard", "low"),
    assets: plain,
    links: { "../work/AGENTS.md": "nowhere" },
  },
];

function lay(dir: string, files: Record<string, string>): void {
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, name)), { recursive: true });
    writeFileSync(join(dir, name), content);
  }
}

const listing = (dir: string): string =>
  readdirSync(dir, { recursive: true }).map(String).sort().join("\n");

function inSandbox(
  spec: Case,
  run: (cwd: string, env: Record<string, string | undefined>, sandbox: string) => void,
): void {
  const sandbox = mkdtempSync("/tmp/select-parity-");
  try {
    const home = join(sandbox, "home");
    const cwd = join(sandbox, "work");
    mkdirSync(home);
    mkdirSync(cwd);
    lay(home, { "assets.yaml": spec.assets, ...spec.home });
    lay(cwd, spec.files ?? {});
    for (const [path, target] of Object.entries(spec.links ?? {}))
      symlinkSync(target, join(home, path));
    if (spec.git === true) spawnSync("git", ["init", "-q"], { cwd });
    if (spec.repo !== undefined) {
      lay(join(sandbox, "repo"), spec.repo);
      spawnSync("git", ["init", "-q"], { cwd: join(sandbox, "repo") });
    }
    // Not `join`, which would collapse a `..` the case is about.
    run(
      spec.cwd === undefined ? cwd : `${cwd}/${spec.cwd}`,
      {
        PATH: process.env.PATH,
        HOME: home,
        AGENT_ORCHESTRATION_ASSETS: `${home}/${spec.assetsAt ?? "assets.yaml"}`,
        LANG: "C.UTF-8",
        PYTHONDONTWRITEBYTECODE: "1",
        ...spec.env,
      },
      sandbox,
    );
  } finally {
    rmSync(sandbox, { recursive: true, force: true });
  }
}

// The product path: the dispatcher resolves the checkout root the ranking reads.
const port = (spec: Case, cwd: string, env: Record<string, string | undefined>) =>
  dispatchSliceA("select", spec.args, {
    cwd,
    route: {
      assets: { preferences: { runtime: { engine: "ts" } } },
      env,
      nativeAvailable: true,
      nodeAvailable: true,
    },
  });

const oracle = (spec: Case, cwd: string, env: Record<string, string | undefined>) =>
  spawnSync("python3", ["-I", orch, "select", ...spec.args], { cwd, encoding: "utf8", env });

for (const spec of ranked)
  await test(`ranked: ${spec.name}`, () => {
    inSandbox(spec, (cwd, env, sandbox) => {
      const before = listing(sandbox);
      const actual = port(spec, cwd, env);
      assert.equal(actual.status, "handled", JSON.stringify(actual));
      const expected = oracle(spec, cwd, env);
      assert.equal(actual.stdout, expected.stdout);
      assert.equal(actual.stderr, expected.stderr);
      assert.equal(actual.exitCode, expected.status);
      assert.equal(listing(sandbox), before, "select wrote a file");
    });
  });

for (const spec of deferred)
  await test(`deferred: ${spec.name}`, () => {
    inSandbox(spec, (cwd, env, sandbox) => {
      const before = listing(sandbox);
      const actual = port(spec, cwd, env);
      assert.equal(actual.status, "defer", JSON.stringify(actual));
      assert.equal(listing(sandbox), before);
      if (spec.python !== undefined)
        assert.ok(oracle(spec, cwd, env).stdout.includes(spec.python), spec.python);
    });
  });
