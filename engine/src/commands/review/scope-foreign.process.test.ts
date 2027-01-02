// Differential tests for `scope` Slice 1: exact `NO_CANDIDATE` and `OUTSIDE_NO_LOCALITY` parity.
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";

import { parseYaml } from "../../core/entry.ts";
import { isDict, type PyJson, type PyObject } from "../landing/forge/py-json.ts";
import { resolveScopeInput } from "./scope-ref.ts";
import {
  ASSETS,
  createScopeFixture,
  foreignRound,
  ITEM,
  leg,
  prForge,
  type Row,
} from "./scope-related-harness.process.test.ts";
import { createScopeRelation } from "./scope-related.ts";

const fx = createScopeFixture();
after(() => fx.cleanup());

const OTHER_BASE = "c".repeat(40);
const OTHER_HEAD = "d".repeat(40);
const unv = (itemId: string, claim = "", itemKind = "unknown"): Row => ({
  version: 1,
  kind: "unverified",
  item_kind: itemKind,
  item_id: itemId,
  claim,
});
const localId = (namespace: string, id: string, extra: Row = {}): Row => ({
  version: 1,
  kind: "local",
  namespace,
  local_id: id,
  ...extra,
});
const cap = (over: Row): Row => leg("review-cap", { decision: "close-and-redesign", ...over });
const impl = (over: Row): Row =>
  leg("implementation", { base: OTHER_BASE, head: OTHER_HEAD, ...over });
const rr = (over: Row): Row =>
  leg("review-round", { base: OTHER_BASE, head: OTHER_HEAD, result: "clean", ...over });
const forgeId = (
  authority: string,
  path: string,
  num: string,
  kind: "pr" | "issue" | "unknown" = "unknown",
  route?: string,
): Row => ({
  version: 1,
  authority,
  repo_path: path,
  kind,
  item_id: num,
  proof:
    route === undefined
      ? { fetch: `${authority}/${path}` }
      : { fetch: `${authority}/${path}`, route },
});

const toPy = (value: unknown): PyJson => {
  if (value === null || value === undefined) return null;
  if (typeof value !== "object") return value as PyJson;
  if (Array.isArray(value)) return value.map(toPy);
  return new Map(
    Object.entries(value as Row).flatMap(([k, v]) => (v === undefined ? [] : [[k, toPy(v)]])),
  );
};

void test("OUTSIDE_NO_LOCALITY: foreign unverified empty item_id, linked_issues:null, len-64, and all events", () => {
  const flatOther = "https:-github.com-other-repo-pull-12";
  const len64Foreign = "https:-github.com-other-very-long-repository-name-pad-12-pull-12";
  assert.equal(len64Foreign.length, 64);

  const cases: readonly (readonly [string, Row[]])[] = [
    [
      "foreign unverified empty item_id select-receipt",
      [leg("select-receipt", { repo: "other", ref: flatOther, ref_identity: unv("", "", "pr") })],
    ],
    [
      "foreign unverified empty item_id implementation (no shadow advisory)",
      [impl({ repo: "other", ref: flatOther, ref_identity: unv("", "", "pr") })],
    ],
    [
      "foreign unverified empty item_id review-round",
      [rr({ repo: "other", ref: flatOther, run_id: "for-unv-1", ref_identity: unv("", "", "pr") })],
    ],
    [
      "foreign select-receipt with linked_issues: null",
      [
        leg("select-receipt", {
          repo: "other",
          ref: "#12",
          linked_issues: null,
          ref_identity: unv("12"),
        }),
      ],
    ],
    [
      "foreign review-round with linked_issues: null",
      [{ ...foreignRound("#12"), linked_issues: null }],
    ],
    [
      "foreign len-64 select-receipt with unverified item_id=12",
      [leg("select-receipt", { repo: "other", ref: len64Foreign, ref_identity: unv("12") })],
    ],
    [
      "foreign len-64 review-cap with unverified item_id=12",
      [cap({ repo: "other", ref: len64Foreign, ref_identity: unv("12") })],
    ],
    [
      "foreign len-64 implementation with unverified empty item_id",
      [impl({ repo: "other", ref: len64Foreign, ref_identity: unv("", "", "pr") })],
    ],
    ["foreign review-cap (#12 legacy)", [cap({ repo: "other", ref: "#12" })]],
    [
      "foreign review-cap (unverified #12)",
      [cap({ repo: "other", ref: "#12", ref_identity: unv("12") })],
    ],
    [
      "foreign review-cap (PR-12 external unverified)",
      [
        cap({
          repo: "other",
          ref: "PR-12",
          ref_identity: localId("other", "PR-12", { external: "unverified" }),
        }),
      ],
    ],
    [
      "foreign dispatch-check (#12 legacy)",
      [leg("dispatch-check", { repo: "other", ref: "#12", result: "ok" })],
    ],
    ["foreign other event (friction #12 legacy)", [leg("friction", { repo: "other", ref: "#12" })]],
    [
      "foreign other event (escalate #12 unverified)",
      [leg("escalate", { repo: "other", ref: "#12", ref_identity: unv("12") })],
    ],
    [
      "foreign verified PR review-round with linked_issues: null",
      [
        rr({
          repo: "other",
          ref: "github.com/other/repo#12",
          linked_issues: null,
          ref_identity: prForge("other/repo", "12"),
        }),
      ],
    ],
    [
      "foreign verified PR implementation with linked_issues: null",
      [
        impl({
          repo: "other",
          ref: "github.com/other/repo#12",
          linked_issues: null,
          ref_identity: prForge("other/repo", "12"),
        }),
      ],
    ],
  ];
  for (const [name, history] of cases) fx.runParity(name, history);

  // Non-GitHub target (ghPath === undefined) + foreign non-local rows
  const forgeRepo = fx.makeRepo(
    "forge-widget",
    "git@forge.example:team/example.git",
    "- Repo-name: forge-widget\n",
  );
  const forgeTarget = "forge.example/team/example#7";
  const forgeForeignCases: readonly (readonly [string, Row[]])[] = [
    [
      "non-GitHub target: foreign forge review-cap",
      [
        cap({
          repo: "other",
          ref: "forge.example/other/repo#7",
          ref_identity: forgeId("forge.example", "other/repo", "7"),
        }),
      ],
    ],
    [
      "non-GitHub target: foreign forge implementation",
      [
        impl({
          repo: "other",
          ref: "forge.example/other/repo#7",
          ref_identity: forgeId("forge.example", "other/repo", "7"),
        }),
      ],
    ],
    [
      "non-GitHub target: foreign unverified #7 select-receipt",
      [leg("select-receipt", { repo: "other", ref: "#7", ref_identity: unv("7") })],
    ],
  ];
  for (const [name, history] of forgeForeignCases)
    fx.runParity(name, history, { repo: forgeRepo, ref: forgeTarget });

  // Unverified target (ghPath === undefined) + foreign non-local rows (distinct ref spelling so scanOther runs)
  const unvTargetCases: readonly (readonly [string, Row[]])[] = [
    [
      "unverified target #12: foreign other#12 select-receipt",
      [leg("select-receipt", { repo: "other", ref: "other#12", ref_identity: unv("12", "other") })],
    ],
    [
      "unverified target #12: foreign github.com/other/repo#12 review-cap",
      [
        cap({
          repo: "other",
          ref: "github.com/other/repo#12",
          ref_identity: prForge("other/repo", "12"),
        }),
      ],
    ],
    [
      "unverified target #12: foreign unverified empty item_id implementation",
      [impl({ repo: "other", ref: flatOther, ref_identity: unv("", "", "pr") })],
    ],
  ];
  for (const [name, history] of unvTargetCases) fx.runParity(name, history, { ref: "#12" });
});

void test("mixed GitHub + non-GitHub remotes do not blind foreign disjoint checks", () => {
  const mixed = fx.makeRepo(
    "mixed-widget",
    "https://github.com/acme/widget.git",
    "- Repo-name: widget\n",
  );
  mixed.g("remote", "add", "mirror", "https://gitlab.example.com/acme/widget.git");
  mixed.g("remote", "add", "gh-mirror", "https://github.com/acme/widget-mirror.git");
  mixed.g("remote", "add", "local-bak", "/tmp/nonexistent-backup.git");

  fx.runParity(
    "mixed remotes: foreign verified GitHub PR implementation",
    [
      impl({
        repo: "other",
        ref: "github.com/other/repo#12",
        ref_identity: prForge("other/repo", "12"),
      }),
    ],
    { repo: mixed },
  );
  fx.runParity(
    "mixed remotes: foreign verified GitHub PR review-cap",
    [
      cap({
        repo: "other",
        ref: "github.com/other/repo#12",
        ref_identity: prForge("other/repo", "12"),
      }),
    ],
    { repo: mixed },
  );
  fx.runParity(
    "mixed remotes control: foreign row matching GitHub mirror remote defers",
    [
      cap({
        repo: "other",
        ref: "github.com/acme/widget-mirror#12",
        ref_identity: prForge("acme/widget-mirror", "12"),
      }),
    ],
    { repo: mixed, expectDefer: true, expectPyCode: 3 },
  );
  fx.runParity(
    "mixed remotes control: foreign row matching non-GitHub mirror remote defers under unverified target",
    [
      cap({
        repo: "other",
        ref: "gitlab.example.com/acme/widget#12",
        ref_identity: forgeId("gitlab.example.com", "acme/widget", "12"),
      }),
    ],
    { repo: mixed, ref: "#12", expectDefer: true, expectPyCode: 3 },
  );
});

void test("NO_CANDIDATE: number in repo name and unrelated local rows across all events", () => {
  const cases: readonly (readonly [string, Row[]])[] = [
    [
      "NO_CANDIDATE: number in repo name (same repo dispatch-check)",
      [
        leg("dispatch-check", {
          ref: "github.com/acme/repo-12#99",
          result: "ok",
          ref_identity: prForge("acme/repo-12", "99"),
        }),
      ],
    ],
    [
      "NO_CANDIDATE: number in repo name (same repo review-cap)",
      [cap({ ref: "github.com/acme/repo-12#99", ref_identity: prForge("acme/repo-12", "99") })],
    ],
    [
      "NO_CANDIDATE: number in repo name (legacy unverified claim)",
      [leg("select-receipt", { ref: "acme/repo-12#99", ref_identity: unv("99", "acme/repo-12") })],
    ],
    [
      "NO_CANDIDATE: plain local docs-12 on dispatch-check (legacy)",
      [leg("dispatch-check", { ref: "docs-12", result: "ok" })],
    ],
    ["NO_CANDIDATE: plain local docs-12 on review-cap (legacy)", [cap({ ref: "docs-12" })]],
    [
      "NO_CANDIDATE: plain local docs-12 on select-receipt (local identity)",
      [leg("select-receipt", { ref: "docs-12", ref_identity: localId("widget", "docs-12") })],
    ],
    [
      "NO_CANDIDATE: plain local docs-12 on friction (other event)",
      [leg("friction", { ref: "docs-12" })],
    ],
    [
      "NO_CANDIDATE: plain local docs-12 on review-round (different base)",
      [rr({ ref: "docs-12" })],
    ],
    [
      "NO_CANDIDATE: plain local docs-12 on implementation (different base)",
      [impl({ ref: "docs-12" })],
    ],
  ];
  for (const [name, history] of cases) fx.runParity(name, history);
});

void test("negative controls: must still defer without writing", () => {
  const { base, head } = fx.mainRepo;
  const select12Plain = fx.writerSelect("12");
  const deferCases: readonly (readonly [string, Row[], number?])[] = [
    [
      "same-repo unverified empty item_id flattened pull-12 select-receipt (pinned)",
      [
        leg("select-receipt", {
          ref: "https:-github.com-acme-widget-pull-12",
          pinned: true,
          ref_identity: unv("", "", "pr"),
        }),
      ],
      3,
    ],
    [
      "same-repo unverified empty item_id flattened pull-12 review-cap",
      [cap({ ref: "https:-github.com-acme-widget-pull-12", ref_identity: unv("", "", "pr") })],
      3,
    ],
    [
      "foreign row with non-empty linked_issues",
      [
        leg("select-receipt", {
          repo: "other",
          ref: "#12",
          linked_issues: ["#12"],
          ref_identity: unv("12"),
        }),
      ],
    ],
    [
      "same-repo PR-12 external unverified review-cap",
      [cap({ ref: "PR-12", ref_identity: localId("widget", "PR-12", { external: "unverified" }) })],
      3,
    ],
    [
      "same-repo len-64 review-cap with colliding item_id=12",
      [cap({ ref: "a".repeat(64), ref_identity: unv("12") })],
      3,
    ],
    [
      "foreign row with shared checkout commit",
      [leg("select-receipt", { repo: "other", ref: "#12", base, head, ref_identity: unv("12") })],
      3,
    ],
    [
      "foreign row with matching checkout fetch endpoint",
      [
        leg("select-receipt", {
          repo: "other",
          ref: "github.com/acme/widget#12",
          ref_identity: prForge("acme/widget", "12"),
        }),
      ],
      3,
    ],
    [
      "foreign row with parent_digest link",
      [
        leg("select-receipt", {
          repo: "other",
          ref: "#12",
          parent_digest: "deadbeef",
          ref_identity: unv("12"),
        }),
      ],
    ],
    [
      "foreign non-local row alongside local foreign row in same project (attempt aggregation)",
      [
        leg("select-receipt", {
          repo: "other",
          ref: "#12",
          attempt_key: "att-1",
          ref_identity: unv("12"),
        }),
        rr({
          repo: "other",
          ref: "#12",
          attempt_key: "att-1",
          base,
          head,
          ref_identity: unv("12"),
        }),
      ],
      3,
    ],
    [
      "same-project forge row with different repo_path (MOVE_HOLD)",
      [
        rr({
          repo: "widget",
          ref: "github.com/acme/old-widget#12",
          ref_identity: prForge("acme/old-widget", "12"),
        }),
      ],
      3,
    ],
    [
      "common-commit foreign forge row with different repo_path",
      [
        rr({
          repo: "other",
          ref: "github.com/other/repo#12",
          base,
          head,
          ref_identity: prForge("other/repo", "12"),
        }),
      ],
      3,
    ],
    [
      "foreign row with pin=true",
      [leg("select-receipt", { repo: "other", ref: "#12", pin: true, ref_identity: unv("12") })],
    ],
    [
      "foreign row with pinned=true",
      [leg("select-receipt", { repo: "other", ref: "#12", pinned: true, ref_identity: unv("12") })],
    ],
    [
      "foreign row with disputed_authorship=true",
      [
        leg("select-receipt", {
          repo: "other",
          ref: "#12",
          disputed_authorship: true,
          ref_identity: unv("12"),
        }),
      ],
    ],
    [
      "foreign row with author_conflict=true",
      [
        leg("select-receipt", {
          repo: "other",
          ref: "#12",
          author_conflict: true,
          ref_identity: unv("12"),
        }),
      ],
    ],
    [
      "foreign row with cap_decision",
      [
        leg("review-round", {
          repo: "other",
          ref: "#12",
          cap_decision: "close-and-redesign",
          ref_identity: unv("12"),
        }),
      ],
    ],
    [
      "foreign review-cap with whitespace in proof.fetch defers",
      [
        cap({
          repo: "other",
          ref: "#12",
          ref_identity: {
            version: 1,
            authority: "github.com",
            repo_path: "acme/widget",
            kind: "pr",
            item_id: "12",
            proof: { fetch: "github.com/ acme/widget" },
          },
        }),
      ],
      3,
    ],
    [
      "contradictory derivation (ref #12 with item_id 99)",
      [leg("select-receipt", { repo: "other", ref: "#12", ref_identity: unv("99") })],
    ],
    [
      "ambiguous route derivation (pull ref with issues claim)",
      [
        leg("select-receipt", {
          repo: "other",
          ref: "https://github.com/other/repo/pull/12",
          ref_identity: unv("12", "https://github.com/other/repo/issues/12"),
        }),
      ],
    ],
    [
      "contradictory proof route derivation (pull ref with issues proof)",
      [
        leg("select-receipt", {
          repo: "other",
          ref: "https://github.com/other/repo/pull/12",
          ref_identity: forgeId("github.com", "other/repo", "12", "issue", "issues"),
        }),
      ],
    ],
    [
      "same-repo unresolved implementation matching exact_subject",
      [impl({ ref: "#12", ref_identity: unv("12") })],
      0,
    ],
    [
      "foreign unverified #12 implementation",
      [impl({ repo: "other", ref: "#12", ref_identity: unv("12") })],
      0,
    ],
    [
      "same-repo local docs-12 plan overlapping target base",
      [impl({ ref: "docs-12", base, head }), rr({ ref: "docs-12", base, head })],
      3,
    ],
    [
      "oldRow spend bound still counts foreign #12 review-round",
      [select12Plain, foreignRound("#12"), fx.ownRound(1), fx.ownRound(2)],
    ],
  ];
  for (const [name, history, expectPyCode] of deferCases)
    fx.runParity(name, history, { expectDefer: true, expectPyCode });

  fx.runParity(
    "unverified target #12 beside foreign verified PR #12 implementation",
    [
      impl({
        repo: "other",
        ref: "github.com/other/repo#12",
        ref_identity: prForge("other/repo", "12"),
      }),
    ],
    { ref: "#12", expectDefer: true, expectPyCode: 0 },
  );

  const forgeRepo = fx.makeRepo(
    "forge-cohort",
    "git@forge.example:team/example.git",
    "- Repo-name: forge-cohort\n",
  );
  fx.runParity(
    "non-GitHub same-repo issue alongside PR defers",
    [
      rr({
        repo: "forge-cohort",
        ref: "https://forge.example/team/example/issues/7",
        ref_identity: forgeId("forge.example", "team/example", "7", "issue", "issues"),
      }),
    ],
    { repo: forgeRepo, ref: "https://forge.example/team/example/pull/7", expectDefer: true },
  );

  const renamed = fx.makeRepo(
    "renamed-foreign",
    "https://github.com/acme/widget.git",
    "- Repo-name: old-widget\n",
  );
  writeFileSync(join(renamed.dir, ".agents/orchestration.md"), "- Repo-name: widget\n");
  renamed.g("add", ".agents");
  renamed.g("commit", "-q", "-m", "rename");
  fx.runParity(
    "foreign row from declared Repo-name history defers",
    [cap({ repo: "old-widget", ref: "#12", ref_identity: unv("12") })],
    {
      repo: { ...renamed, head: renamed.g("rev-parse", "HEAD") },
      expectDefer: true,
      expectPyCode: 3,
    },
  );
});

void test("ctx.locked === true defers any foreign locality check without running git", () => {
  const assets = parseYaml(ASSETS);
  assert.ok(isDict(assets));
  const where = {
    cwd: fx.mainRepo.dir,
    env: {
      PATH: process.env.PATH,
      HOME: join(fx.box, "home"),
      CODEX_HOME: join(fx.box, "codex"),
      CLAUDE_CONFIG_DIR: join(fx.box, "claude"),
    },
  };
  const resolved = resolveScopeInput("widget", ITEM, where);
  assert.ok(resolved !== undefined);
  const target = {
    repo: "widget",
    ref: resolved.label,
    base: fx.mainRepo.base,
    head: fx.mainRepo.head,
  };
  let gitCalls = 0;
  const noGit = () => {
    gitCalls++;
    throw new Error("git must not be called while locked");
  };
  const rel = createScopeRelation(target, ITEM, resolved, {
    locked: true,
    assets,
    where,
    git: noGit,
  });
  assert.ok(rel !== undefined);

  const foreignEntry = toPy(
    leg("select-receipt", { repo: "other", ref: "#12", ref_identity: unv("12") }),
  ) as PyObject;
  const foreignCommitEntry = toPy(
    rr({
      repo: "other",
      ref: "github.com/other/repo#12",
      ref_identity: prForge("other/repo", "12"),
    }),
  ) as PyObject;
  assert.equal(rel.ignoreOther(foreignEntry), false, "locked rescan must defer foreign locality");
  assert.equal(
    rel.ignoreOther(foreignCommitEntry),
    false,
    "locked rescan must defer foreign commit/remote locality",
  );
  assert.equal(
    rel.ignoreOther(toPy(leg("dispatch-check", { ref: "docs-12", result: "ok" })) as PyObject),
    true,
    "pure NO_CANDIDATE needs no git",
  );
  assert.equal(gitCalls, 0, "no git calls permitted while locked");
});
