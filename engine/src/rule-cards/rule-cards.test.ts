import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import {
  compareSemver,
  compileRuleCards,
  DEFAULT_CARD_MAX_TOKENS,
  diffVersions,
  formatRuleCard,
  lookupRuleCard,
  VersionRangeError,
} from "./entry.ts";

void test("compiles scoped and default cards from ATX headings", () => {
  const markdown = [
    "# Rules",
    "Preamble.",
    "## Reviewer selection ##",
    "Pick an eligible reviewer.",
    "### Scoped review <!-- orch:card topic=Reviewer-Selection harness=editor -->",
    "Use the editor review flow.",
    "### Scoped branch",
    "<!-- orch:card topic=reviewer-selection branch=feat/Review -->",
    "Run the branch checks.",
    "```md",
    "## A heading in an example",
    "```",
    "# Appendix",
    "Appendix text.",
  ].join("\r\n");
  const cards = compileRuleCards([{ file: "rules.md", markdown }]);
  assert.deepEqual(
    cards.map(({ topic, harness, branch }) => [topic, harness, branch]),
    [
      ["reviewer-selection", undefined, undefined],
      ["reviewer-selection", undefined, "feat/Review"],
      ["reviewer-selection", "editor", undefined],
    ],
  );
  const card = cards[0];
  assert.ok(card);
  assert.deepEqual(card, {
    id: "rules.md#reviewer-selection",
    source: "rules.md",
    topic: "reviewer-selection",
    heading: "Reviewer selection",
    body: "Pick an eligible reviewer.",
    estTokens: 7,
    truncated: false,
  });
  assert.equal(formatRuleCard(card), "[Reviewer selection]\nPick an eligible reviewer.");
  assert.equal(cards[1]?.body.includes("## A heading in an example"), true);
  assert.equal(cards[1].body.includes("orch:card"), false);
  assert.equal(cards[1].body.includes("Appendix"), false);
});

void test("sorts and deduplicates independently of source order", () => {
  const sources = [
    { file: "z.md", markdown: "## Zebra\nLast.\n## Apple\nSecond." },
    { file: "a.md", markdown: "## Apple\nFirst." },
    { file: "a.md", markdown: "## Apple\nOther." },
  ];
  const cards = compileRuleCards(sources);
  assert.deepEqual(cards, compileRuleCards([...sources].reverse()));
  assert.deepEqual(
    cards.map(({ id, body }) => [id, body]),
    [
      ["a.md#apple", "First."],
      ["z.md#apple", "Second."],
      ["z.md#zebra", "Last."],
    ],
  );
});

void test("trims at complete lines or sentences and bounds the token estimate", () => {
  const sentence = compileRuleCards([
    { file: "rules.md", markdown: `## Rule\nFirst sentence. ${"More text ".repeat(100)}` },
  ])[0];
  assert.ok(sentence);
  assert.equal(sentence.body, "First sentence.…");
  assert.equal(sentence.truncated, true);
  assert.ok(sentence.estTokens <= DEFAULT_CARD_MAX_TOKENS);

  const line = compileRuleCards(
    [{ file: "rules.md", markdown: "## Rule\nFirst line\nSecond line is longer." }],
    { maxTokens: 4 },
  )[0];
  assert.equal(line?.body, "First line…");

  const exact = compileRuleCards([{ file: "rules.md", markdown: "## Rule\nabcd" }], {
    maxTokens: 1,
  });
  assert.equal(exact[0]?.truncated, false);
});

void test("uses a code point boundary when a single word exceeds the budget", () => {
  const source = { file: "rules.md", markdown: `## Rule\n${"😀".repeat(400)}` };
  const card = compileRuleCards([source])[0];
  assert.ok(card);
  assert.equal(card.truncated, true);
  assert.ok(card.body.isWellFormed());
  assert.equal(card.body, `${"😀".repeat(299)}…`);
  assert.equal(card.estTokens, DEFAULT_CARD_MAX_TOKENS);
  assert.equal(compileRuleCards([source], { maxTokens: 0 })[0]?.body, "");
});

void test("ranks exact and fallback scopes and excludes incompatible scopes", () => {
  const scopes = [
    "",
    "harness=editor",
    "branch=main",
    "harness=editor branch=main",
    "harness=terminal branch=main",
    "harness=editor branch=dev",
  ];
  const markdown = scopes
    .map((scope, index) => `## Rule ${index} <!-- orch:card topic=rule ${scope} -->\nRule body.`)
    .join("\n");
  const cards = compileRuleCards([{ file: "rules.md", markdown }]);
  assert.deepEqual(
    lookupRuleCard(cards, { topic: "Rule", harness: "editor", branch: "main" }).map(
      ({ heading }) => heading,
    ),
    ["Rule 3", "Rule 1", "Rule 2", "Rule 0"],
  );
  assert.deepEqual(
    lookupRuleCard(cards, { topic: "rule", branch: "main" }).map(({ heading }) => heading),
    ["Rule 2", "Rule 0"],
  );
  assert.deepEqual(
    lookupRuleCard(cards, { topic: "rule" }).map(({ heading }) => heading),
    ["Rule 0"],
  );
  assert.deepEqual(lookupRuleCard(cards, { topic: "unknown" }), []);
});

const CHANGELOG = [
  "# Changelog",
  "## Unreleased",
  "- Upcoming change.",
  "## v2.0.0",
  "- Second major release.",
  "## 1.9.0",
  "- Added a feature",
  "  with a wrapped description.",
  "## 1.10.0",
  "### Added",
  "* Added another feature.",
  "## 1.8.0",
  "- Starting point.",
].join("\n");

void test("summarizes an exclusive-to-inclusive version range in descending semver order", () => {
  const diff = diffVersions(CHANGELOG, "1.8.0", "v1.10.0");
  assert.equal(diff.fromVersion, "1.8.0");
  assert.equal(diff.toVersion, "v1.10.0");
  assert.deepEqual(diff.versions, [
    { version: "1.10.0", bullets: ["Added another feature."] },
    { version: "1.9.0", bullets: ["Added a feature with a wrapped description."] },
  ]);
  assert.ok(diff.markdown.startsWith("- **1.10.0**"));
  assert.equal(diff.estTokens, Math.ceil(diff.markdown.length / 4));
  assert.equal(diff.omittedVersions, 0);
  assert.deepEqual(diffVersions(CHANGELOG, "1.10.0", "1.10.0").versions, []);
  assert.deepEqual(diffVersions(CHANGELOG, "1.10.0", "2.0.0").versions, [
    { version: "2.0.0", bullets: ["Second major release."] },
  ]);
});

void test("counts versions omitted when the next complete entry would exceed the budget", () => {
  const diff = diffVersions(CHANGELOG, "1.8.0", "2.0.0", { maxTokens: 10 });
  assert.deepEqual(
    diff.versions.map(({ version }) => version),
    ["2.0.0"],
  );
  assert.equal(diff.omittedVersions, 2);
  assert.ok(diff.estTokens <= 10);
  const empty = diffVersions(CHANGELOG, "1.8.0", "2.0.0", { maxTokens: 0 });
  assert.equal(empty.markdown, "");
  assert.equal(empty.omittedVersions, 3);
});

void test("rejects invalid semantic versions and inverted ranges", () => {
  for (const version of ["1.0", "01.2.3", "1.2.3-01", "1.2.3+", " 1.2.3", "1.2.3\n"]) {
    assert.throws(() => diffVersions(CHANGELOG, version, "2.0.0"), VersionRangeError);
    assert.throws(() => diffVersions(CHANGELOG, "1.0.0", version), VersionRangeError);
  }
  assert.throws(() => diffVersions(CHANGELOG, "2.0.0", "1.8.0"), {
    name: "VersionRangeError",
    message: "Version range is inverted: 2.0.0 > 1.8.0",
  });
  assert.throws(() => diffVersions("## 1.02.0\n- Change", "1.0.0", "2.0.0"), VersionRangeError);
});

void test("orders prerelease identifiers and ignores build metadata in precedence", () => {
  const ordered = ["alpha", "alpha.1", "alpha.beta", "beta", "beta.2", "beta.11", "rc.1"]
    .map((suffix) => `2.0.0-${suffix}`)
    .concat("2.0.0");
  const markdown = ordered.map((version) => `## ${version}\n- Change.`).join("\n");
  const diff = diffVersions(markdown, "2.0.0-alpha", "2.0.0+build");
  assert.deepEqual(
    diff.versions.map(({ version }) => version),
    ordered.slice(1).reverse(),
  );
  assert.equal(compareSemver("1.0.0+one", "v1.0.0+two"), 0);
  assert.equal(compareSemver("9007199254740992.0.0", "9007199254740993.0.0"), -1);
});

void test("compiles review guidance and summarizes the repository changelog", () => {
  const references = new URL("../../../skills/agent-orchestration/references/", import.meta.url);
  const review = readFileSync(new URL("review.md", references), "utf8");
  const changelog = readFileSync(new URL("changelog.md", references), "utf8");
  const cards = compileRuleCards([{ file: "review.md", markdown: review }]);
  assert.ok(lookupRuleCard(cards, { topic: "reviewer-selection" }).length > 0);
  assert.ok(cards.every((card) => card.estTokens <= DEFAULT_CARD_MAX_TOKENS));
  // A release archives old entries, so only the newest one is certain to stay.
  const heading = changelog.split("\n").find((line) => line.startsWith("## ")) ?? "";
  const newest = heading.slice(3);
  const diff = diffVersions(changelog, "0.0.0", newest, { maxTokens: Number.MAX_SAFE_INTEGER });
  assert.equal(diff.versions[0]?.version, newest);
  assert.ok(diff.versions.every(({ bullets }) => bullets.length > 0));
});
