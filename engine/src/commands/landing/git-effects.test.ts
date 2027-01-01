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
const BASE_CFG = "local\0core.repositoryformatversion\n0\0command\0core.fsmonitor\nfalse\0";
const REPO_OK = "\nfalse\nfalse\n/nonexistent/ao-test-grafts\n";

function res(code: number, stdout = "", stderr = "", rawBytes?: Uint8Array): GitResult {
  const bytes = rawBytes ?? new TextEncoder().encode(stdout);
  return { code, stdoutBytes: bytes, stdout, stderr, text: code === 0 ? stdout : stdout + stderr };
}

function cfgOut(...entries: string[]): GitResult {
  return res(0, BASE_CFG + entries.map((e) => `local\0${e}\0`).join(""));
}

function repoGuard(args: readonly string[]): GitResult | undefined {
  if (args.includes("rev-parse")) return res(0, REPO_OK);
  if (args.includes("for-each-ref")) return res(0, "");
  if (args.includes("merge-base")) return res(0, `${SHA_A}\n`);
  return undefined;
}

void test("rejects invalid commit SHAs with unreadable", () => {
  const git: Git = () => {
    throw new Error("should not call git for invalid sha");
  };
  const r = detectReplayEffects(git, {
    mergeBase: "not-a-sha",
    ours: SHA_B,
    theirs: SHA_C,
    env: {},
  });
  assert.equal(r.isolated, false);
  assert.deepEqual(r.kinds, ["unreadable"]);
});

void test("fails closed when git config cannot be read, lacks repo scopes, or has invalid UTF-8 bytes", () => {
  const failGit: Git = () => res(128, "", "fatal: bad config");
  const r1 = detectReplayEffects(failGit, {
    mergeBase: SHA_A,
    ours: SHA_B,
    theirs: SHA_C,
    includeDiffDrivers: false,
    env: {},
  });
  assert.equal(r1.isolated, false);
  assert.deepEqual(r1.kinds, ["unreadable"]);

  // Empty config (e.g. GIT_CONFIG=/dev/null): missing local & command scopes -> refuses.
  const hiddenCfg: Git = (args) => (args.includes("config") ? res(0, "") : res(0, ""));
  const rHidden = detectReplayEffects(hiddenCfg, {
    mergeBase: SHA_A,
    ours: SHA_B,
    theirs: SHA_C,
    includeDiffDrivers: false,
    env: {},
  });
  assert.equal(rHidden.isolated, false);
  assert.deepEqual(rHidden.kinds, ["unreadable"]);

  // Invalid UTF-8 byte 0xff in relevant config entry.
  const badBytes = new Uint8Array([
    ...new TextEncoder().encode(BASE_CFG + "local\0merge.default\n"),
    0xff,
    0x00,
  ]);
  const badUtf8: Git = (args) => (args.includes("config") ? res(0, "", "", badBytes) : res(0, ""));
  const r2 = detectReplayEffects(badUtf8, {
    mergeBase: SHA_A,
    ours: SHA_B,
    theirs: SHA_C,
    includeDiffDrivers: false,
    env: {},
  });
  assert.equal(r2.isolated, false);
  assert.deepEqual(r2.kinds, ["unreadable"]);
});

void test("handles Git <2.41 lacking --no-lazy-fetch: fail-closed on promisor, fallback on non-promisor", () => {
  const promisorOldGit: Git = (args) => {
    if (args.includes("config")) return cfgOut("extensions.partialclone\nlazy");
    if (args.includes("--no-lazy-fetch")) return res(129, "", "unknown option: --no-lazy-fetch");
    throw new Error("must not run without --no-lazy-fetch when promisor is configured");
  };
  const r1 = detectReplayEffects(promisorOldGit, {
    mergeBase: SHA_A,
    ours: SHA_B,
    theirs: SHA_C,
    includeDiffDrivers: false,
    env: {},
  });
  assert.equal(r1.isolated, false);
  assert.equal(r1.promisor, true);
  assert.deepEqual(r1.kinds, ["partial-object"]);

  const nonPromisorOldGit: Git = (args) => {
    if (args.includes("config")) return cfgOut("core.bare\nfalse");
    if (args.includes("--no-lazy-fetch")) return res(129, "", "unknown option: --no-lazy-fetch");
    return repoGuard(args) ?? res(0, "");
  };
  const r2 = detectReplayEffects(nonPromisorOldGit, {
    mergeBase: SHA_A,
    ours: SHA_B,
    theirs: SHA_C,
    includeDiffDrivers: false,
    env: {},
  });
  assert.equal(r2.isolated, true);
  assert.equal(r2.promisor, false);
});

void test("parses bare boolean config keys and multi-valued promisor keys", () => {
  const bareBoolGit: Git = (args) => {
    if (args.includes("config"))
      return cfgOut(
        "merge.renormalize",
        "remote.origin.promisor\ntrue",
        "remote.origin.promisor\nfalse",
      );
    const guard = repoGuard(args);
    if (guard) return guard;
    if (args.includes("diff-tree")) return res(0, `:100644 100644 ${BLOB_1} ${BLOB_2} M\0f.txt\0`);
    if (args.includes("ls-tree")) return res(0, "");
    if (args.includes("cat-file"))
      return res(
        0,
        `${SHA_A} commit\n${SHA_B} commit\n${SHA_C} commit\n${BLOB_1} blob\n${BLOB_2} blob\n`,
      );
    if (args.includes("check-attr")) {
      const attrs = "merge diff filter text crlf eol ident working-tree-encoding".split(" ");
      const out = attrs
        .map((a) => `f.txt\0${a}\0${a === "text" ? "set" : "unspecified"}\0`)
        .join("");
      return res(0, out);
    }
    return res(0, "");
  };
  const r = detectReplayEffects(bareBoolGit, {
    mergeBase: SHA_A,
    ours: SHA_B,
    theirs: SHA_C,
    includeDiffDrivers: false,
    env: {},
  });
  assert.equal(r.promisor, true);
  assert.equal(r.renormalize, true);
  assert.equal(r.isolated, false);
  assert.deepEqual(r.kinds, ["renormalize"]);
});

void test("decodes stdoutBytes directly: preserves CR in paths and rejects invalid UTF-8 bytes", () => {
  const seenStdin: string[] = [];
  const crBytes = new TextEncoder().encode(`:100644 100644 ${BLOB_1} ${BLOB_2} M\0a\rb\0`);
  const crGit: Git = (args, input) => {
    if (args.includes("config")) return cfgOut("merge.fx.driver\necho");
    const guard = repoGuard(args);
    if (guard) return guard;
    if (args.includes("diff-tree"))
      // Simulate runGit's CR->LF mangling in res.stdout while stdoutBytes retains \r.
      return res(0, `:100644 100644 ${BLOB_1} ${BLOB_2} M\0a\nb\0`, "", crBytes);
    if (args.includes("check-attr")) {
      const sent = new TextDecoder().decode(input ?? new Uint8Array());
      seenStdin.push(sent);
      const attrs = "merge diff filter text crlf eol ident working-tree-encoding".split(" ");
      const out = attrs
        .map((a) => `a\rb\0${a}\0${a === "merge" ? "fx" : "unspecified"}\0`)
        .join("");
      return res(0, out.replaceAll("\r", "\n"), "", new TextEncoder().encode(out));
    }
    return res(0, "");
  };
  const rCr = detectReplayEffects(crGit, {
    mergeBase: SHA_A,
    ours: SHA_B,
    theirs: SHA_C,
    includeDiffDrivers: false,
    env: {},
  });
  assert.equal(rCr.isolated, false);
  assert.ok(rCr.kinds.includes("merge-driver"));
  assert.ok(seenStdin.every((s) => s === "a\rb\0"));

  // Raw invalid UTF-8 byte 0xff in diff-tree stdoutBytes fails closed.
  const badDiffBytes = new Uint8Array([
    ...new TextEncoder().encode(`:100644 100644 ${BLOB_1} ${BLOB_2} M\0bad`),
    0xff,
    0x00,
  ]);
  const badDiff: Git = (args) =>
    args.includes("config") ? cfgOut() : (repoGuard(args) ?? res(0, "", "", badDiffBytes));
  const rBad = detectDiffEffects(badDiff, { from: SHA_A, to: SHA_B, env: {} });
  assert.equal(rBad.isolated, false);
  assert.deepEqual(rBad.kinds, ["unreadable"]);
});

void test("fails closed on octopus merge commit or any unbound Git without env", () => {
  const octopus: Git = (args) => {
    if (args.includes("config")) return cfgOut();
    const guard = repoGuard(args);
    if (guard) return guard;
    if (args.includes("rev-list")) return res(0, `${SHA_A} ${SHA_B} ${SHA_C} ${BLOB_1}\n`);
    return res(0, "");
  };
  const rOct = detectMergeCommitEffects(octopus, {
    commits: [SHA_A],
    includeDiffDrivers: false,
    env: {},
  });
  assert.equal(rOct.isolated, false);
  assert.deepEqual(rOct.kinds, ["unreadable"]);

  // Unbound raw Git without env refuses regardless of includeDiffDrivers.
  const plain: Git = (args) =>
    args.includes("config") ? cfgOut() : (repoGuard(args) ?? res(0, ""));
  for (const includeDiffDrivers of [true, false]) {
    const r = detectDiffEffects(plain, { from: SHA_A, to: SHA_B, includeDiffDrivers });
    assert.equal(r.isolated, false);
    assert.deepEqual(r.kinds, ["unreadable"]);
  }
});
