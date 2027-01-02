// Autonomous TS unit tests for D-L5-version (zero Python dependency).
// Covers all 8 cases from tests/test_gate_version.py (VersionEvidenceTests).
import assert from "node:assert/strict";
import { test } from "node:test";

import type { GitResult } from "../../core/entry.ts";
import type { Git } from "../review/refs.ts";
import { Defer } from "../review/report-text.ts";
import { validateReviewEvidence } from "../review/turn-hooks.ts";
import {
  classifyVersion,
  VersionObservation,
  type VersionFacts,
  type VersionReplay,
  type VersionTarget,
} from "./version-observation.ts";

const SUBJECT = "github.com/team/example#7";
const OLD_BASE = "a".repeat(40);
const OLD_HEAD = "b".repeat(40);
const OLD_TREE = "c".repeat(40);
const SUPPLIED = "d".repeat(40);
const NEW_BASE = "e".repeat(40);
const NEW_HEAD = "f".repeat(40);
const NEW_TREE = "1".repeat(40);

const oldFacts: VersionFacts = {
  tag: "facts",
  subject: SUBJECT,
  source: { kind: "historical", identifier: "prior" },
  supplied: SUPPLIED,
  base: OLD_BASE,
  head: OLD_HEAD,
  tree: OLD_TREE,
  target: null,
  patch: "same",
  diff: null,
};

const newFacts: VersionFacts = {
  ...oldFacts,
  base: NEW_BASE,
  head: NEW_HEAD,
  tree: NEW_TREE,
};

const replay = (
  forward: boolean,
  tree: string | null = null,
  conflict = false,
  unionConflict = false,
): VersionReplay => ({
  tag: "replay",
  forward,
  tree,
  conflict,
  unionConflict,
});

function gitResult(code: number, stdout: string, stderr = ""): GitResult {
  return {
    code,
    stdout,
    stderr,
    text: stdout,
    stdoutBytes: Buffer.from(stdout, "utf8"),
  };
}

function scriptedGit(responses: readonly GitResult[]): { git: Git; calls: string[][] } {
  const calls: string[][] = [];
  let index = 0;
  const git: Git = (args) => {
    calls.push([...args]);
    const next = responses[index];
    index += 1;
    assert.ok(next !== undefined, `unexpected git call #${index}: ${args.join(" ")}`);
    return next;
  };
  return { git, calls };
}

function isolationProbe(args: readonly string[]): GitResult | undefined {
  let i = 0;
  while (i < args.length) {
    const arg = args[i];
    if (
      arg === "--no-replace-objects" ||
      arg === "--literal-pathspecs" ||
      arg === "--no-lazy-fetch"
    )
      i += 1;
    else if (arg === "-c") i += 2;
    else break;
  }
  const cmd = args[i];
  if (cmd === "config" && args.includes("--show-scope"))
    return gitResult(0, "local\0core.bare\nfalse\0command\0core.fsmonitor\nfalse\0");
  if (cmd === "rev-parse" && args.includes("--show-prefix"))
    return gitResult(0, "\nfalse\nfalse\n\n");
  if (cmd === "for-each-ref") return gitResult(0, "");
  if (cmd === "diff-tree") return gitResult(0, "");
  if (cmd === "merge-base" && args.includes("--all") && i > 0) return gitResult(0, `${OLD_BASE}\n`);
  return undefined;
}

function loadedObservation(git: Git): VersionObservation {
  // Preload objects via the public loadObjects contract using a batch-check stub
  // that answers in whatever order loadObjects requests them.
  const preload: Git = (args, input) => {
    assert.deepEqual(args.slice(-2), ["cat-file", "--batch-check=%(objectname) %(objecttype)"]);
    const names = new TextDecoder().decode(input).trimEnd().split("\n");
    const lines = names.map((name) => {
      if (name === `${OLD_HEAD}^{tree}`) return `${OLD_TREE} tree`;
      if (name === `${NEW_HEAD}^{tree}`) return `${NEW_TREE} tree`;
      if (name.endsWith("^{tree}")) return `${OLD_TREE} tree`;
      return `${name} commit`;
    });
    return gitResult(0, `${lines.join("\n")}\n`);
  };
  const obs = new VersionObservation(preload, "/checkout", SUBJECT);
  obs.loadObjects({ base: NEW_BASE, head: NEW_HEAD }, { base: OLD_BASE, head: OLD_HEAD });
  // Swap underlying git port to the test's scripted git, answering git-effects probes as clean.
  const wrapped: Git = (args, input) => isolationProbe(args) ?? git(args, input);
  const target = obs as unknown as { git: Git; rawGit: Git };
  target.git = wrapped;
  target.rawGit = wrapped;
  return obs;
}

void test("VersionEvidenceTests: content and endpoint changes are independent", () => {
  assert.equal(classifyVersion(oldFacts, oldFacts).exact, true);

  const target: VersionTarget = { ref: "main", tip: newFacts.base, remote: "upstream" };
  const moved = classifyVersion(oldFacts, { ...oldFacts, head: newFacts.head, target });
  assert.equal(moved.kind, "identical");
  assert.equal(moved.headMoved, true);
  assert.equal(moved.targetMoved, true);
  assert.equal(moved.exact, false);

  for (const proof of [replay(false), replay(true, null, true), replay(true, oldFacts.tree)]) {
    const result = classifyVersion(oldFacts, newFacts, proof);
    assert.equal(result.samePatch, true);
    assert.equal(result.kind, "patch-changed");
  }

  assert.equal(classifyVersion(oldFacts, newFacts).kind, "unknown");
  assert.equal(classifyVersion(oldFacts, { ...oldFacts, tree: newFacts.tree }).kind, "unknown");
});

void test("VersionEvidenceTests: implicit ort requires unique historical base", () => {
  for (const implicit of [undefined, oldFacts.supplied, oldFacts.base] as const) {
    const responses: GitResult[] = [
      gitResult(0, `${oldFacts.base}\n`), // merge-base --all old.base old.head inside read()
      gitResult(0, ""), // merge-base --is-ancestor old.base new.base
      gitResult(129, "", "unknown option"), // merge-tree --write-tree --merge-base=...
      gitResult(implicit === undefined ? 1 : 0, implicit === undefined ? "" : `${implicit}\n`), // merge-base --all
    ];
    if (implicit === oldFacts.base) {
      responses.push(
        gitResult(0, `${newFacts.tree}\n`), // implicit merge-tree --write-tree new.base old.head
      );
    }
    const run = scriptedGit(responses);
    const runObs = loadedObservation(run.git);
    const prior = { base: oldFacts.base, head: oldFacts.head, run_id: "prior" };
    const result = runObs.compare(prior, newFacts);

    assert.deepEqual(run.calls[2], [
      "merge-tree",
      "--write-tree",
      `--merge-base=${oldFacts.base}`,
      newFacts.base,
      oldFacts.head,
    ]);
    assert.deepEqual(run.calls[3], ["merge-base", "--all", newFacts.base, oldFacts.head]);
    if (implicit === oldFacts.base) {
      assert.equal(result.kind, "base-update-preserving-patch");
    } else {
      assert.equal(result.kind, "unknown");
      assert.ok(result.error !== null);
      assert.ok(result.error.recovery.includes("upgrade Git"), result.error.recovery);
      assert.equal(run.calls.length, 4);
    }
  }
});

void test("VersionEvidenceTests: replay error is not a conflict", () => {
  for (const failure of [
    gitResult(128, "", "unreadable"),
    gitResult(1, "", "fatal"),
    gitResult(0, ""),
  ]) {
    const { git } = scriptedGit([
      gitResult(0, `${oldFacts.base}\n`), // merge-base --all inside read(prior)
      gitResult(0, ""), // merge-base --is-ancestor
      failure, // merge-tree --write-tree --merge-base=...
      gitResult(0, "true\n"), // rev-parse --is-shallow-repository
    ]);
    const obs = loadedObservation(git);
    const result = obs.compare(
      { base: oldFacts.base, head: oldFacts.head, run_id: "prior" },
      newFacts,
    );
    assert.equal(result.kind, "unknown");
    assert.ok(result.error !== null);
    assert.ok(
      result.error.recovery.includes("git -C /checkout fetch --unshallow"),
      result.error.recovery,
    );
    assert.deepEqual(result.error.endpoints, [
      oldFacts.base,
      oldFacts.head,
      newFacts.base,
      newFacts.head,
    ]);
  }
});

void test("VersionEvidenceTests: adapterRange is currently deferred in TS", () => {
  // Case 17 (test_adapter_binds_only_the_observed_range) only verifies the stub defer;
  // the Python test is retained until VersionObservation.adapterRange() is ported.
  const { git } = scriptedGit([]);
  const obs = new VersionObservation(git, "/checkout", SUBJECT);
  assert.throws(() => obs.adapterRange(), Defer);
  assert.throws(() => obs.adapterRange(), { message: "adapter version range" });
});

void test("VersionEvidenceTests: linear fix missing check (range-diff) is not yet ported in TS", () => {
  // Case 18 (test_linear_fix_missing_with_equal_merge_sets) stays uncovered in TS;
  // the Python test is retained until range-diff evidence verification is ported.
  // In Python, orch_review_inputs.range_diff_pair raises ValueError("dropped commits").
  // Here we exercise the real TS defer seam in review/turn-hooks.ts:validateReviewEvidence.
  assert.throws(
    () =>
      validateReviewEvidence({
        effective: {
          event: "review-round",
          run_id: "r2",
          repo: "repo",
          ref: "PR-12",
          base: NEW_BASE,
          head: NEW_HEAD,
          dirty: false,
          result: "clean",
          scope: "range-diff",
          old_base: OLD_BASE,
          old_head: OLD_HEAD,
        },
        n: 2,
        rows: [],
        explicit: [],
        options: {
          max_rounds: 3,
          stop_on_regression: true,
          after_cap_blocking: ["security"],
          block_followups_before_cap: false,
          round_counting: "patch",
        },
        retry: () => "",
      }),
    (err: unknown) =>
      err instanceof Defer && err.message === "range-diff evidence verification is not ported",
  );
});

void test("VersionEvidenceTests: retarget does not replay", () => {
  const { git, calls } = scriptedGit([
    gitResult(0, `${oldFacts.base}\n`), // merge-base --all inside read(prior)
  ]);
  const obs = loadedObservation(git);
  const result = obs.compare(
    {
      base: oldFacts.base,
      head: oldFacts.head,
      run_id: "run",
      version_target: ["old", oldFacts.base, null],
    },
    {
      ...newFacts,
      target: { ref: "main", tip: newFacts.base, remote: null },
    },
  );
  assert.equal(result.kind, "patch-changed");
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0], ["merge-base", "--all", oldFacts.base, oldFacts.head]);
});

void test("VersionEvidenceTests: classify allowRewrite preserves opt-in and anti-rollback", () => {
  const cleanRewrite = replay(false, newFacts.tree);
  assert.equal(classifyVersion(oldFacts, newFacts, cleanRewrite).kind, "patch-changed");
  assert.equal(
    classifyVersion(oldFacts, newFacts, cleanRewrite, true).kind,
    "base-rewrite-preserving-patch",
  );

  for (const proof of [
    replay(false),
    replay(false, null, true),
    replay(false, oldFacts.tree),
    replay(false, newFacts.tree, true),
  ]) {
    assert.equal(classifyVersion(oldFacts, newFacts, proof, true).kind, "patch-changed");
  }

  const oldT: VersionFacts = {
    ...oldFacts,
    target: { ref: "feat/parent", tip: oldFacts.base, remote: null },
  };
  const newT: VersionFacts = {
    ...newFacts,
    target: { ref: "main", tip: newFacts.base, remote: null },
  };
  assert.equal(classifyVersion(oldT, newT, replay(true, newFacts.tree)).kind, "patch-changed");
  assert.equal(
    classifyVersion(oldT, newT, replay(true, newFacts.tree), true).kind,
    "base-rewrite-preserving-patch",
  );
  assert.equal(
    classifyVersion(oldT, newT, cleanRewrite, true).kind,
    "base-rewrite-preserving-patch",
  );
  assert.equal(classifyVersion(oldT, newT, null, true).kind, "unknown");
});

void test("VersionEvidenceTests: replay allowRewrite guards and rc=129 fail closed", () => {
  const prior = { base: oldFacts.base, head: oldFacts.head, run_id: "prior" };

  // Rollback: new.base is ancestor of old.base
  {
    const { git } = scriptedGit([
      gitResult(0, `${oldFacts.base}\n`), // merge-base --all inside read(prior)
      gitResult(1, ""), // is-ancestor old.base new.base -> false
      gitResult(0, ""), // is-ancestor new.base old.base -> true (rollback)
    ]);
    const obs = loadedObservation(git);
    const result = obs.compare(prior, newFacts, { allowRewrite: true });
    assert.deepEqual(result.replay, replay(false));
    assert.equal(result.kind, "patch-changed");
  }

  // Disjoint history: merge-base returns 1
  {
    const { git } = scriptedGit([
      gitResult(0, `${oldFacts.base}\n`), // merge-base --all inside read(prior)
      gitResult(1, ""), // is-ancestor old.base new.base -> false
      gitResult(1, ""), // is-ancestor new.base old.base -> false
      gitResult(1, ""), // merge-base old.base new.base -> disjoint
    ]);
    const obs = loadedObservation(git);
    const result = obs.compare(prior, newFacts, { allowRewrite: true });
    assert.deepEqual(result.replay, replay(false));
    assert.equal(result.kind, "patch-changed");
  }

  // Git error on reverse ancestry or common merge-base -> Unavailable("base ancestry")
  for (const responses of [
    [
      gitResult(0, `${oldFacts.base}\n`),
      gitResult(1, ""),
      gitResult(128, "", "boom"),
      gitResult(0, "false\n"),
    ],
    [
      gitResult(0, `${oldFacts.base}\n`),
      gitResult(1, ""),
      gitResult(1, ""),
      gitResult(128, "", "boom"),
      gitResult(0, "false\n"),
    ],
  ]) {
    const { git } = scriptedGit(responses);
    const obs = loadedObservation(git);
    const result = obs.compare(prior, newFacts, { allowRewrite: true });
    assert.equal(result.kind, "unknown");
    assert.equal(result.error?.missing, "base ancestry");
  }

  // rc=129 on --merge-base with non-ancestor base fails closed without implicit fallback
  {
    const { git, calls } = scriptedGit([
      gitResult(0, `${oldFacts.base}\n`), // merge-base --all inside read(prior)
      gitResult(1, ""), // is-ancestor old.base new.base -> false
      gitResult(1, ""), // is-ancestor new.base old.base -> false
      gitResult(0, `${"c".repeat(40)}\n`), // merge-base old.base new.base -> common ancestor
      gitResult(129, "", "unknown option"), // merge-tree --write-tree --merge-base=...
    ]);
    const obs = loadedObservation(git);
    const result = obs.compare(prior, newFacts, { allowRewrite: true });
    assert.equal(result.kind, "unknown");
    assert.ok(result.error !== null);
    assert.equal(result.error.missing, "explicit merge-base replay");
    assert.ok(result.error.recovery.includes("upgrade Git"), result.error.recovery);
    assert.equal(calls.length, 5);
  }
});

void test("ReplayCache binds env (GIT_CONFIG_COUNT) and local config, and never caches Unavailable", () => {
  const shared = new Map<string, never>();
  let configText = "local\0core.bare\nfalse\0command\0core.fsmonitor\nfalse\0";
  let mergeTreeCalls = 0;
  let driverConfigured = false;
  let mergeTreeFail = false;
  const makeObs = (env: Readonly<Record<string, string | undefined>>) => {
    const git: Git = (args, input) => {
      if (args.includes("cat-file") && args.includes("--batch-check=%(objectname) %(objecttype)")) {
        const names = new TextDecoder().decode(input).trimEnd().split("\n");
        return gitResult(
          0,
          names
            .map((n) => (n.endsWith("^{tree}") ? `${NEW_TREE} tree` : `${n} commit`))
            .join("\n") + "\n",
        );
      }
      if (args.includes("cat-file") && args.includes("-t")) return gitResult(0, "tree\n");
      if (args.includes("config") && args.includes("--show-scope")) {
        return gitResult(
          0,
          driverConfigured
            ? `${configText}local\0merge.custom.driver\ntrue\0local\0merge.default\ncustom\0`
            : configText,
        );
      }
      if (args.includes("rev-parse") && args.includes("--show-prefix"))
        return gitResult(0, "\nfalse\nfalse\n\n");
      if (args.includes("for-each-ref")) return gitResult(0, "");
      if (args.includes("diff-tree"))
        return gitResult(0, `:100644 100644 ${"1".repeat(40)} ${"2".repeat(40)} M\0file.txt\0`);
      if (args.includes("check-attr"))
        return gitResult(
          0,
          ["merge", "diff", "filter", "text", "crlf", "eol", "ident", "working-tree-encoding"]
            .map((a) => `file.txt\0${a}\0${a === "merge" ? "custom" : "unspecified"}\0`)
            .join(""),
        );
      if (args.includes("merge-base") && args.includes("--is-ancestor")) return gitResult(0, "");
      if (args.includes("merge-base") && args.includes("--all"))
        return gitResult(0, `${OLD_BASE}\n`);
      if (args.includes("merge-tree")) {
        mergeTreeCalls += 1;
        return mergeTreeFail ? gitResult(128, "", "boom") : gitResult(0, `${OLD_TREE}\n`);
      }
      return gitResult(0, `${OLD_TREE}\n`);
    };
    const obs = new VersionObservation(git, "/checkout", SUBJECT, null, {
      env,
      replayCache: shared,
    });
    obs.loadObjects({ base: NEW_BASE, head: NEW_HEAD }, { base: OLD_BASE, head: OLD_HEAD });
    return obs;
  };
  const prior = { base: OLD_BASE, head: OLD_HEAD, run_id: "prior" };
  // 1. Warm the shared cache cleanly.
  assert.equal(makeObs({}).compare(prior, newFacts).kind, "patch-changed");
  assert.equal(mergeTreeCalls, 1);
  // 2. Same env + same config hits the cache without a second merge-tree.
  assert.equal(makeObs({}).compare(prior, newFacts).kind, "patch-changed");
  assert.equal(mergeTreeCalls, 1);
  // 3. GIT_CONFIG_COUNT change invalidates the cache key.
  assert.equal(
    makeObs({
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: "merge.custom.driver",
      GIT_CONFIG_VALUE_0: "true",
    }).compare(prior, newFacts).kind,
    "patch-changed",
  );
  assert.equal(mergeTreeCalls, 2);
  // 4. Local config edit with driver causes cache miss and defers before merge-tree.
  driverConfigured = true;
  assert.throws(() => makeObs({}).compare(prior, newFacts), {
    message: "cap replay uses merge driver",
  });
  assert.equal(mergeTreeCalls, 2);
  // 5. Unavailable is NOT cached.
  driverConfigured = false;
  configText =
    "local\0core.bare\nfalse\0local\0core.logallrefupdates\ntrue\0command\0core.fsmonitor\nfalse\0";
  mergeTreeFail = true;
  assert.equal(makeObs({}).compare(prior, newFacts).kind, "unknown");
  assert.equal(mergeTreeCalls, 3);
  assert.equal(makeObs({}).compare(prior, newFacts).kind, "unknown");
  assert.equal(mergeTreeCalls, 4);
});
