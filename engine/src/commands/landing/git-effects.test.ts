import assert from "node:assert/strict";
import { test } from "node:test";

import type { GitResult } from "../../core/entry.ts";
import type { Git } from "../review/refs.ts";
import { detectDiffEffects, detectMergeCommitEffects, detectReplayEffects } from "./git-effects.ts";

const SHA_A = "1".repeat(40);
const SHA_B = "2".repeat(40);
const SHA_C = "3".repeat(40);
const BLOB_1 = "a".repeat(40);
const BLOB_2 = "b".repeat(40);

function res(code: number, stdout = "", stderr = ""): GitResult {
  const bytes = new TextEncoder().encode(stdout);
  return { code, stdoutBytes: bytes, stdout, stderr, text: code === 0 ? stdout : stdout + stderr };
}

void test("rejects invalid commit SHAs with unreadable", () => {
  const git: Git = () => {
    throw new Error("should not call git for invalid sha");
  };
  const r = detectReplayEffects(git, { mergeBase: "not-a-sha", ours: SHA_B, theirs: SHA_C });
  assert.equal(r.isolated, false);
  assert.deepEqual(r.kinds, ["unreadable"]);
});

void test("fails closed when git config cannot be read or contains invalid UTF-8 in relevant key", () => {
  const failGit: Git = () => res(128, "", "fatal: bad config");
  const r1 = detectReplayEffects(failGit, { mergeBase: SHA_A, ours: SHA_B, theirs: SHA_C });
  assert.equal(r1.isolated, false);
  assert.deepEqual(r1.kinds, ["unreadable"]);

  const badUtf8: Git = (args) => {
    if (args.includes("config")) return res(0, "merge.default\n\uFFFD\0");
    return res(0, "");
  };
  const r2 = detectReplayEffects(badUtf8, { mergeBase: SHA_A, ours: SHA_B, theirs: SHA_C });
  assert.equal(r2.isolated, false);
  assert.deepEqual(r2.kinds, ["unreadable"]);
});

void test("handles Git <2.41 lacking --no-lazy-fetch: fail-closed on promisor, fallback on non-promisor", () => {
  const promisorOldGit: Git = (args) => {
    if (args.includes("config")) return res(0, "extensions.partialclone\nlazy\0");
    if (args.includes("--no-lazy-fetch")) return res(129, "", "unknown option: --no-lazy-fetch");
    throw new Error("must not run without --no-lazy-fetch when promisor is configured");
  };
  const r1 = detectReplayEffects(promisorOldGit, { mergeBase: SHA_A, ours: SHA_B, theirs: SHA_C });
  assert.equal(r1.isolated, false);
  assert.equal(r1.promisor, true);
  assert.deepEqual(r1.kinds, ["partial-object"]);

  const nonPromisorOldGit: Git = (args) => {
    if (args.includes("config")) return res(0, "core.bare\nfalse\0");
    if (args.includes("--no-lazy-fetch")) return res(129, "", "unknown option: --no-lazy-fetch");
    if (args.includes("diff-tree")) return res(0, "");
    return res(0, "");
  };
  const r2 = detectReplayEffects(nonPromisorOldGit, {
    mergeBase: SHA_A,
    ours: SHA_B,
    theirs: SHA_C,
  });
  assert.equal(r2.isolated, true);
  assert.equal(r2.promisor, false);
});

void test("parses bare boolean config keys (no newline) for merge.renormalize and remote.*.promisor", () => {
  const bareBoolGit: Git = (args) => {
    if (args.includes("config")) return res(0, "merge.renormalize\0remote.origin.promisor\0");
    if (args.includes("diff-tree")) return res(0, `:100644 100644 ${BLOB_1} ${BLOB_2} M\0f.txt\0`);
    if (args.includes("ls-tree")) return res(0, "");
    if (args.includes("cat-file"))
      return res(
        0,
        `${SHA_A} commit\n${SHA_B} commit\n${SHA_C} commit\n${BLOB_1} blob\n${BLOB_2} blob\n`,
      );
    if (args.includes("check-attr")) {
      const attrs = ["merge", "diff", "filter", "text", "eol", "ident", "working-tree-encoding"];
      const out = attrs
        .map((a) => `f.txt\0${a}\0${a === "text" ? "set" : "unspecified"}\0`)
        .join("");
      return res(0, out);
    }
    return res(0, "");
  };
  const r = detectReplayEffects(bareBoolGit, { mergeBase: SHA_A, ours: SHA_B, theirs: SHA_C });
  assert.equal(r.promisor, true);
  assert.equal(r.renormalize, true);
  assert.equal(r.isolated, false);
  assert.deepEqual(r.kinds, ["renormalize"]);
});

void test("fails closed on non-UTF-8 diff-tree path or octopus merge commit", () => {
  const nonUtf8Diff: Git = (args) => {
    if (args.includes("config")) return res(0, "");
    if (args.includes("diff-tree"))
      return res(0, `:100644 100644 ${BLOB_1} ${BLOB_2} M\0bad\uFFFD.txt\0`);
    return res(0, "");
  };
  const r1 = detectDiffEffects(nonUtf8Diff, { from: SHA_A, to: SHA_B });
  assert.equal(r1.isolated, false);
  assert.deepEqual(r1.kinds, ["unreadable"]);

  const octopus: Git = (args) => {
    if (args.includes("config")) return res(0, "");
    if (args.includes("rev-list")) return res(0, `${SHA_A} ${SHA_B} ${SHA_C} ${BLOB_1}\n`);
    return res(0, "");
  };
  const r2 = detectMergeCommitEffects(octopus, { commits: [SHA_A] });
  assert.equal(r2.isolated, false);
  assert.deepEqual(r2.kinds, ["unreadable"]);
});
