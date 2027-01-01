import { readFileSync } from "node:fs";

import type { TwinCase } from "../case-runner.ts";

const ref = "github.com/example/fixture#7";
const now = "2026-12-01T00:00:00+00:00";
const work = {
  event: "implementation",
  repo: "fixture",
  base: "{base}",
  head: "{head}",
  role: "implementer",
  provider: "claude",
  model: "claude-opus-5-5",
  family: "anthropic",
  effort: "high",
  ts: now,
  idempotency_key: "a".repeat(32),
};
// Repeat an existing receipt so both passes have a pinned key, even on the base engine.
const repeat = {
  ...work,
  ref,
  ref_identity: {
    version: 1,
    kind: "pr",
    authority: "github.com",
    repo_path: "example/fixture",
    item_id: "7",
    proof: { fetch: "github.com/example/fixture" },
  },
};
function local(label: string, repo = "other", extra: object = {}) {
  return {
    ...work,
    repo,
    ref: label,
    idempotency_key: "b".repeat(32),
    ref_identity: { version: 1, kind: "local", namespace: repo, local_id: label, ...extra },
  };
}
function plan(extra: object = {}) {
  const first = local("topic", "other", extra);
  return [
    first,
    { ...first, event: "review-round", result: "clean", idempotency_key: "c".repeat(32) },
  ];
}
const defer = { exit: 1, reason: "scope receipt identity" };
function check(
  name: string,
  history: object[],
  expected: TwinCase["expected"] = "answer",
  cache = false,
): TwinCase {
  return {
    name,
    git: true,
    ledgerLocks: true,
    // Identity cache timestamps and inode numbers differ across copies.
    ...(cache ? {} : { ledgerCache: false as const }),
    expected,
    argv: [
      "scope",
      "--repo",
      "{work}",
      "--ref",
      ref,
      "--base",
      "{base}",
      "--head",
      "{head}",
      "--author-role",
      "implementer",
      "--author",
      "claude:claude-opus-5-5@high",
      "--now",
      now,
      "--catalog",
      "{config}/catalog.yaml",
      "--ledger",
      "{config}/ledger.jsonl",
    ],
    files: {
      "home/.config/agent-orchestration/catalog.yaml": readFileSync(
        new URL("../../../../../skills/agent-orchestration/catalog.yaml", import.meta.url),
        "utf8",
      ),
      "home/.config/agent-orchestration/ledger.jsonl": history
        .map((row) => JSON.stringify(row) + "\n")
        .join(""),
    },
  };
}
export const cases = [
  check("percent-path", [
    { ...local("100%-done.md"), ref: "100--done.md", base: "c".repeat(40) },
    repeat,
  ]),
  check("percent-escape", [
    { ...local("50%25.md"), ref: "50-25.md", base: "c".repeat(40), head: "d".repeat(40) },
    repeat,
  ]),
  check("percent-number", [{ ...local("7%"), ref: "7", base: "c".repeat(40) }], defer, true),
  check(
    "percent-independent",
    [{ ...local("7%"), ref: "7", base: "c".repeat(40), head: "d".repeat(40) }],
    defer,
  ),
  check("foreign-short", [local("pr-007")], defer),
  check("foreign-number", [local("7")], defer),
  check("foreign-other-number", [local("pr-008"), repeat]),
  check("own-short", [local("pr-007", "fixture"), repeat]),
  check("reviewed-plan", plan()),
  check("unreviewed-invalid-version", [local("topic", "other", { version: 2 }), repeat]),
  check("unreviewed-extra-key", [local("topic", "other", { unexpected: true }), repeat]),
  check("prior-base-shared-head", [{ ...local("pr-007"), base: "c".repeat(40) }], defer),
  check("unrelated-commits", [
    { ...local("pr-007"), base: "c".repeat(40), head: "d".repeat(40) },
    repeat,
  ]),
  check("number-in-topic", [local("docs-7"), repeat]),
  check("invalid-version", plan({ version: 2 }), defer),
  check("extra-key", plan({ unexpected: true }), defer),
];
