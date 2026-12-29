// Differential tests for `scope` sharing the item-relation predicate with `dispatch-check`.
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";

import {
  ASSETS,
  createScopeFixture,
  foreignRound,
  ITEM,
  leg,
  prForge,
  storeMeta,
  type Row,
} from "./scope-related-harness.process.test.ts";

const fx = createScopeFixture();
after(() => fx.cleanup());

const select12Plain = fx.writerSelect("12");
const select12OwnCap = fx.writerSelect("12", [fx.ownRound(1)]);
const select12ForeignCap = fx.writerSelect("12", [foreignRound("#12")]);
const select12MixedCap = fx.writerSelect("12", [fx.ownRound(1), foreignRound("#12")]);
const select99 = fx.writerSelect("99");
const check12Ok = fx.writerCheck("12");
const check12Executed = fx.writerCheck("12", { "--executed-model": "claude-opus-5-5" });
const check12Anon = fx.writerCheck("12", {}, "anonymous");
const check12Split = fx.writerCheck("12", {}, "split");
const check12Direct = fx.writerCheck("12", {}, "direct");
const check12Legacy = fx.writerCheck("12", {}, "legacy");
const check12Unverified = fx.writerCheck("12", fx.missingOpts);
const check12Mismatch = fx.writerCheck("12", { "--effort": "low" });
assert.equal(check12Ok.result, "ok");
assert.equal(check12Executed.executed_model, "claude-opus-5-5");
assert.equal(check12Ok.harness, "t3");
assert.equal(check12Ok.provider_instance, "claude");
assert.equal(check12Unverified.result, "unverified");
assert.equal(check12Mismatch.result, "mismatch");
const check99Executed = fx.writerCheck("99", { "--executed-model": "claude-opus-5-5" });
const impl99 = fx.writerScopeRow("github.com/acme/widget#99");
const otherRepo = fx.makeRepo("other", "https://github.com/other/repo.git");
const foreignImpl12 = fx.writerScopeRow("github.com/other/repo#12", otherRepo);

void test("scope answers natively over Python-written select/check ref_shadow and other-item rows", () => {
  const unv12 = { version: 1, kind: "unverified", item_kind: "unknown", item_id: "12", claim: "" };
  const noShadow = (ref: string, claim = "", item_kind = "unknown"): Row => ({
    ...select12Plain,
    ref,
    ref_shadow: undefined,
    exact_shorthand: undefined,
    ref_identity: { ...unv12, claim, item_kind },
  });
  const localSelect: Row = {
    ...select99,
    ref: "plan:other",
    ref_shadow: undefined,
    exact_shorthand: undefined,
    ref_identity: { version: 1, kind: "local", namespace: "widget", local_id: "plan:other" },
  };
  const cases: readonly (readonly [string, Row[]])[] = [
    ["same item select with dispatch shadow", [select12Plain]],
    ["same item select with own cap shadow", [select12OwnCap]],
    ["same item select with foreign cap shadow", [select12ForeignCap]],
    ["same item select with mixed cap shadows", [select12MixedCap]],
    ["same item select without ref_shadow (#12)", [noShadow("#12")]],
    [
      "same item select without ref_shadow (acme/widget#12)",
      [noShadow("acme/widget#12", "acme/widget")],
    ],
    [
      "same item select without ref_shadow (flattened pull)",
      [noShadow("https:-github.com-acme-widget-pull-12", "", "pr")],
    ],
    ["same item dispatch-check ok", [check12Ok]],
    ["same item dispatch-check ok with executed_model", [check12Executed]],
    ["same item dispatch-check ok anonymous", [check12Anon]],
    ["same item dispatch-check ok split ordered", [check12Split]],
    ["same item dispatch-check direct", [check12Direct]],
    ["same item dispatch-check unverified", [check12Unverified]],
    ["same item dispatch-check mismatch", [check12Mismatch]],
    [
      "same item dispatch-check without provider_instance",
      [{ ...check12Ok, provider_instance: undefined }],
    ],
    ["other item select with ref_shadow (#99)", [select99]],
    ["other item dispatch-check with ref_shadow (#99)", [check99Executed]],
    [
      "other item implementation with ref_shadow (#99)",
      [{ ...impl99, ref_shadow: select99.ref_shadow }],
    ],
    [
      "other item review-round with ref_shadow (#99)",
      [
        {
          ...fx.ownRound(1, "github.com/acme/widget#99", prForge("acme/widget", "99")),
          ref_shadow: select99.ref_shadow,
        },
      ],
    ],
    ["other item local select (plan:other)", [localSelect]],
    ["other repo verified PR implementation (#12)", [foreignImpl12]],
    ["other repo unverified #12 select", [{ ...select12Plain, repo: "other" }]],
    ["other repo unverified #12 review-round", [foreignRound("#12")]],
    ["legacy no-ref select with store metadata", [leg("select", storeMeta("1"))]],
    [
      "legacy plain-local complete with store metadata",
      [leg("complete", { ref: "docs-cleanup", findings: 2, ...storeMeta("2") })],
    ],
    [
      "legacy same-repo plain-local naming number (docs-12)",
      [leg("select", { ref: "docs-12", ...storeMeta("3") })],
    ],
    ["legacy #12 select without ref_identity", [leg("select", { ref: "#12", ...storeMeta("6") })]],
    [
      "legacy #12 complete without ref_identity",
      [leg("complete", { ref: "#12", ...storeMeta("7") })],
    ],
    [
      "legacy #12 dispatch-check without ref_identity",
      [leg("dispatch-check", { ref: "#12", result: "ok" })],
    ],
    ["legacy #99 select without ref_identity", [leg("select", { ref: "#99", ...storeMeta("8") })]],
    [
      "legacy pr-99 and acme/widget#99 select without ref_identity",
      [leg("select", { ref: "pr-99" }), leg("select", { ref: "acme/widget#99" })],
    ],
    [
      "legacy #99 review-round without ref_identity",
      [leg("review-round", { ref: "#99", result: "clean" })],
    ],
    [
      "legacy #99 implementation without ref_identity",
      [leg("implementation", { ref: "#99", base: "c".repeat(40), head: "d".repeat(40) })],
    ],
    [
      "legacy foreign #12 select without ref_identity",
      [leg("select", { repo: "other", ref: "#12" })],
    ],
    [
      "same item select with 2 own review-rounds below cap",
      [select12Plain, fx.ownRound(1), fx.ownRound(2)],
    ],
    [
      "combined real-history replay below cap",
      [
        leg("select", storeMeta("4")),
        leg("select", { ref: "#99" }),
        leg("select", { ref: "#12" }),
        select99,
        check99Executed,
        impl99,
        localSelect,
        foreignImpl12,
        foreignRound("#12"),
        select12Plain,
        check12Unverified,
        check12Executed,
        fx.ownRound(1),
      ],
    ],
  ];
  for (const [name, history] of cases) fx.runParity(name, history);

  for (const altRef of ["acme/widget#12", "GitHub.com/Acme/Widget#12"])
    fx.runParity(`verified alt spelling ${altRef}`, [select12Plain, select99], { ref: altRef });

  const unvHistory: Row[] = [
    leg("select", storeMeta("5")),
    leg("select", { ref: "#99" }),
    select99,
    check99Executed,
    localSelect,
  ];
  for (const unvRef of ["#12", "12", "pr-12", "acme/other#12", "PR-12"])
    fx.runParity(`unverified claim ${unvRef}`, unvHistory, { ref: unvRef });
  fx.runParity("unverified claim #12 --full", unvHistory, { ref: "#12", full: true });

  const forgeRepo = fx.makeRepo("forge-widget", "git@forge.example:team/example.git");
  fx.runParity("non-GitHub forge ref with unrelated #99 ref_shadow", [select99, check99Executed], {
    ref: "forge.example/team/example#7",
    repo: forgeRepo,
  });
});

void test("scope still defers without writing on cap, parent, foreign-impl, legacy-no-item and malformed controls", () => {
  const dispatch = { reader: "dispatch", current: "same", shadow: "unresolved" };
  const writeAssets = (name: string, text: string) => {
    const p = join(fx.box, name);
    writeFileSync(p, text);
    return p;
  };
  const capAssets2 = writeAssets("cap2.yaml", ASSETS.replace("max_rounds: 3", "max_rounds: 2"));
  const harnessAssets = writeAssets(
    "harness-cap1.yaml",
    ASSETS + "harnesses:\n  codex:\n    preferences:\n      review:\n        max_rounds: 1\n",
  );
  const legacyRefsAssets = writeAssets(
    "legacy-refs.yaml",
    ASSETS + "    legacy_item_refs:\n      widget: []\n",
  );
  const aliasAssets = writeAssets(
    "alias.yaml",
    ASSETS.replace(
      "preferences:\n",
      "preferences:\n  ledger:\n    repo_aliases:\n      old-widget: widget\n",
    ),
  );

  fx.runParity(
    "old select at default cap (3 rounds)",
    [select12Plain, fx.ownRound(1), fx.ownRound(2), fx.ownRound(3)],
    { expectDefer: true, expectPyCode: 3 },
  );
  fx.runParity(
    "old check at configured max_rounds=2",
    [check12Ok, fx.ownRound(1), fx.ownRound(2)],
    {
      assets: capAssets2,
      expectDefer: true,
      expectPyCode: 3,
    },
  );
  fx.runParity("old select at harness overlay max_rounds=1", [select12Plain, fx.ownRound(1)], {
    assets: harnessAssets,
    extraEnv: { T3CODE_THREAD_ID: "", CODEX_THREAD_ID: "codex-1" },
    expectDefer: true,
    expectPyCode: 3,
  });

  const deferCases: readonly (readonly [string, Row[], number?])[] = [
    ["legacy binding shadow on check", [check12Legacy]],
    [
      "conservative spend bound counts foreign #12 round",
      [select12Plain, foreignRound("#12"), fx.ownRound(1), fx.ownRound(2)],
    ],
    [
      "legacy #12 select at host cap",
      [leg("select", { ref: "#12" }), fx.ownRound(1), fx.ownRound(2), fx.ownRound(3)],
      3,
    ],
    [
      "legacy #12 implementation without ref_identity",
      [leg("implementation", { ref: "#12", base: "c".repeat(40), head: "d".repeat(40) })],
      0,
    ],
    [
      "legacy #12 review-round without ref_identity",
      [leg("review-round", { ref: "#12", result: "clean" })],
    ],
    [
      "legacy #12 review-cap without ref_identity",
      [leg("review-cap", { ref: "#12", decision: "close-and-redesign" })],
      3,
    ],
    [
      "legacy #12 select with ref_shadow and no ref_identity",
      [leg("select", { ref: "#12", ref_shadow: [dispatch] })],
    ],
    [
      "legacy foreign #12 implementation",
      [
        leg("implementation", {
          repo: "other",
          ref: "#12",
          base: "c".repeat(40),
          head: "d".repeat(40),
        }),
      ],
      0,
    ],
    ["old select with empty ref_shadow", [{ ...select12Plain, ref_shadow: [] }]],
    [
      "old select with extra mark key",
      [{ ...select12Plain, ref_shadow: [{ ...dispatch, extra: true }] }],
    ],
    ["old select with exact_run=false", [{ ...select12Plain, exact_run: false }]],
    ["old select with exact_shorthand=false", [{ ...select12Plain, exact_shorthand: false }]],
    ["old select with pinned=true", [{ ...select12Plain, pinned: true }], 3],
    ["old select with parent_digest", [{ ...select12Plain, parent_digest: "deadbeef" }]],
    ["old select with blocking=true", [{ ...select12Plain, blocking: true }]],
    ["old select with linked_issues", [{ ...select12Plain, linked_issues: ["#12"] }]],
    ["old select with commit base", [{ ...select12Plain, base: fx.mainRepo.base }]],
    ["old check with unknown field", [{ ...check12Ok, unknown: true }]],
    ["old check with _ledger_order=0", [{ ...check12Ok, _ledger_order: 0 }]],
    ["old check with request launch id", [{ ...check12Ok, request: "launch-" + "a".repeat(32) }]],
    [
      "parent link on unrelated row beside old select",
      [select12Plain, { ...select99, parent_digest: "abc" }],
    ],
    [
      "foreign unverified #12 implementation",
      [{ ...foreignImpl12, ref: "#12", ref_identity: select12Plain.ref_identity }],
      0,
    ],
    [
      "foreign #12 select tied to checkout commit",
      [{ ...select12Plain, repo: "other", base: fx.mainRepo.base, head: fx.mainRepo.head }],
      3,
    ],
    [
      "foreign #12 review-cap",
      [leg("review-cap", { repo: "other", ref: "#12", decision: "close-and-redesign" })],
    ],
    [
      "legacy local plan overlapping range",
      [
        leg("implementation", { ref: "topic", base: fx.mainRepo.base, head: fx.mainRepo.head }),
        leg("review-round", {
          ref: "topic",
          base: fx.mainRepo.base,
          head: fx.mainRepo.head,
          result: "clean",
        }),
      ],
      3,
    ],
    ["legacy row without ref (non-legacy event)", [leg("retro")]],
    ["legacy no-ref select with non-string host_id", [leg("select", { host_id: 42 })]],
    ["legacy row with empty ref", [leg("select", { ref: "" })]],
    ["row with ref='item'", [leg("select", { ref: "item" })]],
    [
      "unverified row with empty item_id",
      [
        leg("select", {
          ref: "#",
          ref_identity: {
            version: 1,
            kind: "unverified",
            item_kind: "unknown",
            item_id: "",
            claim: "",
          },
        }),
      ],
    ],
    ["percent-encoded ref", [{ ...select99, ref: "%2312" }]],
    ["64-char truncated ref", [{ ...select99, ref: "a".repeat(64) }]],
  ];
  for (const [name, history, expectPyCode] of deferCases)
    fx.runParity(name, history, { expectDefer: true, expectPyCode });

  fx.runParity("unverified #12 beside verified #12 impl", [fx.writerScopeRow(ITEM)], {
    ref: "#12",
    expectDefer: true,
    expectPyCode: 0,
  });
  fx.runParity("legacy_item_refs configured beside old select", [select12Plain], {
    assets: legacyRefsAssets,
    expectDefer: true,
  });
  fx.runParity("aliased repo #12 row defers", [{ ...select12Plain, repo: "old-widget" }], {
    assets: aliasAssets,
    expectDefer: true,
  });

  const renamed = fx.makeRepo(
    "renamed",
    "https://github.com/acme/widget.git",
    "- Repo-name: old-name\n",
  );
  writeFileSync(join(renamed.dir, ".agents/orchestration.md"), "- Repo-name: widget\n");
  renamed.g("add", ".agents");
  renamed.g("commit", "-q", "-m", "rename");
  fx.runParity(
    "foreign #12 row from historical Repo-name",
    [{ ...select12Plain, repo: "old-name" }],
    {
      repo: { ...renamed, head: renamed.g("rev-parse", "HEAD") },
      expectDefer: true,
      expectPyCode: 3,
    },
  );
});
