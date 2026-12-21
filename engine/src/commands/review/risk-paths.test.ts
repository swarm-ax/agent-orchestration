import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { loadPolicy } from "../../core/entry.ts";
import type { PolicyFile } from "../../core/entry.ts";
import {
  UnclassifiedDiff,
  autoPath,
  classifyHighRisk,
  highRiskRules,
  parseRawDiff,
  riskPathMatcher,
} from "./entry.ts";
import type { HighRiskInput } from "./entry.ts";

const root = resolve(fileURLToPath(new URL("../../../../", import.meta.url)));

function policyInput(repo: string): HighRiskInput {
  const read = (file: PolicyFile) => {
    try {
      return readFileSync(join(root, repo, file));
    } catch {
      return undefined;
    }
  };
  const fields = loadPolicy(repo, read).fields;
  const options = JSON.parse(fields.get("Review-options") ?? "{}") as Record<string, unknown>;
  const exclude = options.auto_activating_exclude as string[] | undefined;
  return { rules: highRiskRules(fields.get("High risk") ?? ""), autoActivatingExclude: exclude };
}

const paths = [
  ".github/workflows/ci.yml",
  ".github/workflows/README.md",
  ".github",
  "tools/pinned-rules.json",
  "skills/agent-orchestration/scripts/orch_policy_parser.py",
  "skills/agent-orchestration/scripts/orch_scope.py",
  "skills",
  "src/a/x.ts",
  "src/c/x.ts",
  "src/a",
  "src",
  ".agents/orchestration.md",
  "hooks/react/x.js",
  "hooks/react",
  "hooks/x.js",
  "hooks",
  ".claude/settings.json",
  ".codex/config.toml",
  ".codex/test_x.py",
  "docs/hooks/x",
  "release/notes",
  "README.md",
  "engine/src/main.ts",
];
const ci = ".github/workflows/ci.yml";
const workflowDoc = ".github/workflows/README.md";
const parser = "skills/agent-orchestration/scripts/orch_policy_parser.py";
const policy = ".agents/orchestration.md";
const settings = ".claude/settings.json";
const autoTail = [".codex/config.toml", "release/notes"];

// Recorded from Python risk_path_matcher over orch._load_repo_policy of each repository.
const golden: readonly { repo: string; file: string[]; subtree: string[] }[] = [
  {
    repo: ".",
    file: [ci, workflowDoc, "tools/pinned-rules.json", parser],
    subtree: [ci, workflowDoc, ".github", "tools/pinned-rules.json", parser, "skills"],
  },
  {
    repo: "tests/fixtures/happy-path-inputs/policy-globs",
    file: ["src/a/x.ts"],
    subtree: ["src/a/x.ts", "src/a", "src"],
  },
  {
    repo: "tests/fixtures/behaviour/inputs/hooks",
    file: [ci, policy, "hooks/react/x.js", "hooks/react", "hooks/x.js", settings, ...autoTail],
    subtree: [ci, ".github", policy, "hooks/react/x.js", "hooks/react", "hooks/x.js", "hooks"]
      .concat(settings)
      .concat(autoTail),
  },
  {
    repo: "tests/fixtures/behaviour/inputs/retro-automatic-risk",
    file: [ci, policy, "hooks/react", "hooks/x.js", settings, ...autoTail],
    subtree: [ci, ".github", policy, "hooks/x.js", "hooks", settings, ...autoTail],
  },
];

void test("matches the High risk rules of real policy files like Python", () => {
  for (const { repo, file, subtree } of golden) {
    const matcher = riskPathMatcher(policyInput(repo));
    assert.ok(matcher, repo);
    assert.deepEqual(
      paths.filter((path) => matcher(path)),
      file,
      repo,
    );
    assert.deepEqual(
      paths.filter((path) => matcher(path, true)),
      subtree,
      repo,
    );
  }
});

void test("classifies a changed-path list into risk and the matched paths", () => {
  const input = policyInput(".");
  assert.deepEqual(classifyHighRisk(input, ["README.md", ".github/workflows/ci.yml", "skills"]), {
    risk: "high",
    matchedPaths: [".github/workflows/ci.yml"],
  });
  assert.deepEqual(classifyHighRisk(input, [{ path: "skills", gitlink: true }, "README.md"]), {
    risk: "high",
    matchedPaths: ["skills"],
  });
  assert.deepEqual(classifyHighRisk(input, ["README.md", "engine/src/main.ts"]), {
    risk: "unchanged",
    matchedPaths: [],
  });
  const classOnly = { rules: [{ kind: "class", value: "release publishing" }] } as const;
  assert.equal(riskPathMatcher(classOnly), undefined);
  assert.deepEqual(classifyHighRisk(classOnly, [".github/workflows/ci.yml"]), {
    risk: "unchanged",
    matchedPaths: [],
  });
});

void test("keeps Python path semantics for case, dotfiles, ./ and newlines", () => {
  const matcher = riskPathMatcher({
    rules: [
      { kind: "glob", value: "./db/**" },
      { kind: "glob", value: ".env*" },
      { kind: "source", value: "./sub/mod/file.py" },
    ],
  });
  assert.ok(matcher);
  assert.equal(matcher("db/x.sql"), true);
  assert.equal(matcher("DB/x.sql"), false);
  assert.equal(matcher("./db/x.sql"), false);
  assert.equal(matcher(".env.local"), true);
  assert.equal(matcher("a/.env"), false);
  assert.equal(matcher("sub/mod/file.py"), true);
  assert.equal(matcher("sub", true), true);
  assert.equal(matcher("db/a\rb.sql"), true);
  // Python parity: `**` stops at a newline (reported upstream as a fail-open gap).
  assert.equal(matcher("db/a\nb.sql"), false);
  const github = riskPathMatcher({ rules: [{ kind: "class", value: "auto-activating" }] });
  assert.ok(github);
  assert.equal(github(".github/workflows/a\nb.yml"), false);
});

void test("excludes only auto-activating paths and only whole subtrees for gitlinks", () => {
  const matcher = riskPathMatcher({
    rules: [{ kind: "class", value: "auto-activating" }],
    autoActivatingExclude: ["hooks/", "release/*"],
  });
  assert.ok(matcher);
  const cases = ["hooks/x", "hooks", "release/x", "release", "release/a/b"];
  assert.deepEqual(
    cases.map((path) => [matcher(path), matcher(path, true)]),
    [
      [false, false],
      [false, false],
      [false, true],
      [false, true],
      [true, true],
    ],
  );
  const deep = riskPathMatcher({
    rules: highRiskRules("vendor/lib/**; deep/a/b/c.txt; x/**/y.md; source:sub/mod/file.py"),
  });
  assert.ok(deep);
  const tree = ["vendor", "vendor/lib", "deep", "deep/a", "deep/a/b", "x", "x/q", "sub", "sub/mod"];
  for (const path of tree) assert.deepEqual([deep(path), deep(path, true)], [false, true], path);
  assert.equal(deep("other", true), false);
});

void test("decides which paths auto-activate like Python auto_path", () => {
  const expected: readonly (readonly [string, boolean])[] = [
    ["x/DOC/y", false],
    ["a/b.MD", false],
    ["a/b.md\n", false],
    ["fixtures", false],
    ["te\u017fts/x", false],
    ["a/\u212aey", true],
    ["x/__TESTS__/y", false],
    [".codex/x_test.py", true],
    [".codex/a/test_b.py", false],
    [".codex/A.SPEC.js", false],
    [".codex/hooks/test_b.py", true],
    [".pi/x-test.ts", false],
    [".pi/hooks/x-test.ts", true],
    [".agents/orchestration.md", true],
  ];
  for (const [path, auto] of expected) assert.equal(autoPath(path), auto, JSON.stringify(path));
});

void test("reads High risk rules like Python _normalize_policy_for_matcher", () => {
  const glob = (value: string) => ({ kind: "glob", value }) as const;
  const cases: readonly (readonly [string, readonly unknown[]])[] = [
    [
      "x/**; class:release publishing; source:./a.py",
      [
        glob("x/**"),
        { kind: "class", value: "release publishing" },
        { kind: "source", value: "./a.py" },
      ],
    ],
    ["  ; ;x;", [glob("x")]],
    [
      "class:  auto-activating ; source: sub/f.py ;db/**",
      [
        { kind: "class", value: "auto-activating" },
        { kind: "source", value: "sub/f.py" },
        glob("db/**"),
      ],
    ],
    ["src/[a;b]/**", [glob("src/[a"), glob("b]/**")]],
    ["class:", [{ kind: "class", value: "" }]],
    ["a\u00a0;\u2003b", [glob("a"), glob("b")]],
    ["CLASS:x; Source:y", [glob("CLASS:x"), glob("Source:y")]],
  ];
  for (const [value, rules] of cases) assert.deepEqual(highRiskRules(value), rules, value);
});

void test("reads git diff --raw -z records and marks gitlinks", () => {
  const raw =
    ":100644 100644 aaa bbb M\0src/a.py\0:000000 160000 000 ccc A\0vendor/lib\0" +
    ":160000 000000 ccc 000 D\0old\0:100644 100644 a b M\0semi;colon\nnew\0";
  assert.deepEqual(parseRawDiff(raw), [
    { path: "src/a.py", gitlink: false },
    { path: "vendor/lib", gitlink: true },
    { path: "old", gitlink: true },
    { path: "semi;colon\nnew", gitlink: false },
  ]);
  assert.deepEqual(parseRawDiff(""), []);
  assert.throws(() => parseRawDiff(":100644 100644 a b M\0"), UnclassifiedDiff);
});
