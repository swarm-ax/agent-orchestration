// Differential tests for the remaining scope-receipt blocker classes and colliding counterexamples.
import { after, test } from "node:test";

import {
  createScopeFixture,
  leg,
  prForge,
  type Row,
} from "./scope-related-harness.process.test.ts";

const fx = createScopeFixture();
after(() => fx.cleanup());

const OTHER_BASE = "c".repeat(40);
const OTHER_HEAD = "d".repeat(40);
const TS = "2026-11-01T00:00:00+00:00";
const unv = (itemId: string, claim = ""): Row => ({
  version: 1,
  kind: "unverified",
  item_kind: "unknown",
  item_id: itemId,
  claim,
});
const localId = (id: string, extra: Row = {}): Row => ({
  version: 1,
  kind: "local",
  namespace: "widget",
  local_id: id,
  ...extra,
});
const cap = (over: Row): Row => leg("review-cap", { decision: "close-and-redesign", ...over });
const noRepo = (event: string, over: Row = {}): Row => ({ event, ts: TS, ...over });

void test("class 1: rows without ref/repo or with ref:null skip natively when unrelated and defer on collision", () => {
  const unrelated: readonly (readonly [string, Row[]])[] = [
    ["retro without ref", [leg("retro")]],
    ["retro without ref or repo", [noRepo("retro")]],
    ["ReviewFindingAdjudicated without ref", [leg("ReviewFindingAdjudicated")]],
    ["ReviewFindingAdjudicated without ref or repo", [noRepo("ReviewFindingAdjudicated")]],
    ["select-receipt with ref:null", [leg("select-receipt", { ref: null })]],
    ["select-receipt with ref:null and no repo", [noRepo("select-receipt", { ref: null })]],
    ["select-receipt without repo (#99)", [noRepo("select-receipt", { ref: "#99" })]],
    ["select-receipt with empty repo (#99)", [leg("select-receipt", { repo: "", ref: "#99" })]],
    ["select-receipt with null repo (#99)", [leg("select-receipt", { repo: null, ref: "#99" })]],
    ["dispatch-check without repo (#99)", [noRepo("dispatch-check", { ref: "#99" })]],
    ["dispatch-check with empty repo (#99)", [leg("dispatch-check", { repo: "", ref: "#99" })]],
    ["select with empty ref", [leg("select", { ref: "" })]],
  ];
  for (const [name, history] of unrelated) fx.runParity(name, history);

  const colliding: readonly (readonly [string, Row[], number?])[] = [
    [
      "select-receipt ref:null with colliding ref_identity item_id=12",
      [leg("select-receipt", { ref: null, pinned: true, ref_identity: unv("12") })],
      3,
    ],
    [
      "review-cap without ref with colliding ref_identity item_id=12",
      [cap({ ref_identity: unv("12") })],
      3,
    ],
    ["retro without ref but with parent_digest", [leg("retro", { parent_digest: "deadbeef" })]],
    [
      "select-receipt without repo naming #12 (pinned)",
      [noRepo("select-receipt", { ref: "#12", pinned: true })],
      3,
    ],
    [
      "dispatch-check with empty repo naming #12 (pinned)",
      [leg("dispatch-check", { repo: "", ref: "#12", pinned: true })],
      3,
    ],
    ["select-receipt with non-string ref", [leg("select-receipt", { ref: 12 })]],
  ];
  for (const [name, history, expectPyCode] of colliding)
    fx.runParity(name, history, { expectDefer: true, expectPyCode });
});

void test("class 2: long labels (>=64 chars) skip natively when unrelated and defer when prefix or item collides", () => {
  const long64 = "https:-github.com-acme-very-long-unrelated-repo-name-99-pull-999";
  const long80 = "https://github.com/acme/very-long-unrelated-repository-name-padding-here/pull/99";
  const unrelated: readonly (readonly [string, Row[]])[] = [
    ["select-receipt with 64-char unrelated ref", [leg("select-receipt", { ref: long64 })]],
    ["select with 64-char unrelated ref", [leg("select", { ref: long64 })]],
    ["dispatch-check with 64-char unrelated ref", [leg("dispatch-check", { ref: long64 })]],
    ["select-receipt with >64-char unrelated ref", [leg("select-receipt", { ref: long80 })]],
    ["select with >64-char unrelated ref", [leg("select", { ref: long80 })]],
    ["dispatch-check with >64-char unrelated ref", [leg("dispatch-check", { ref: long80 })]],
    [
      "select with 65-char label whose [:64] ends in 12",
      [leg("select", { ref: "a".repeat(62) + "123" })],
    ],
  ];
  for (const [name, history] of unrelated) fx.runParity(name, history);

  const longSlug = "acme/very-long-repository-name-that-reaches-sixty-four-chars";
  const longRepo = fx.makeRepo(
    "long-widget",
    `https://github.com/${longSlug}.git`,
    "- Repo-name: long-widget\n",
  );
  const longTarget = `github.com/${longSlug}#12`;
  const truncatedPrefix = `github.com-${longSlug.replace("/", "-")}#12`.slice(0, 64);
  fx.runParity(
    "64-char truncated prefix collides with long target",
    [cap({ repo: "long-widget", ref: truncatedPrefix })],
    { repo: longRepo, ref: longTarget, expectDefer: true, expectPyCode: 3 },
  );

  const colliding: readonly (readonly [string, Row[], number?])[] = [
    [
      ">64-char URL label naming target #12",
      [cap({ ref: "https://github.com/acme/very-long-repository-name-padding-here/pull/12" })],
      3,
    ],
    [
      "64-char label with colliding ref_identity item_id=12",
      [cap({ ref: "a".repeat(64), ref_identity: unv("12") })],
      3,
    ],
    ["64-char label containing 12", [leg("select", { ref: "a".repeat(62) + "12" })]],
  ];
  for (const [name, history, expectPyCode] of colliding)
    fx.runParity(name, history, { expectDefer: true, expectPyCode });
});

void test("class 3: unverified rows with empty item_id skip natively when unrelated and defer on collision", () => {
  const flat99 = "https:-github.com-acme-widget-pull-99";
  const unvImpl = leg("implementation", {
    ref: flat99,
    base: OTHER_BASE,
    head: OTHER_HEAD,
    ref_identity: unv(""),
  });
  const unvEvents: readonly (readonly [string, Row])[] = [
    ["select-receipt", leg("select-receipt", { ref: flat99, ref_identity: unv("") })],
    ["select", leg("select", { ref: "#", ref_identity: unv("") })],
    ["dispatch-check", leg("dispatch-check", { ref: "repo#", ref_identity: unv("") })],
    ["friction", leg("friction", { ref: flat99, ref_identity: unv("") })],
    ["complete", leg("complete", { ref: flat99, ref_identity: unv("") })],
    [
      "review-round",
      leg("review-round", {
        ref: flat99,
        base: OTHER_BASE,
        head: OTHER_HEAD,
        result: "clean",
        ref_identity: unv(""),
      }),
    ],
    ["review-cap", cap({ ref: flat99, ref_identity: unv("") })],
    ["implementation", unvImpl],
    ["escalate", leg("escalate", { ref: flat99, ref_identity: unv("") })],
  ];
  for (const [event, row] of unvEvents)
    fx.runParity(`unverified empty item_id unrelated ${event}`, [row]);

  fx.runParity("unverified empty item_id implementation beside unverified #12 target", [unvImpl], {
    ref: "#12",
  });

  const colliding: readonly (readonly [string, Row[], number?])[] = [
    [
      "unverified empty item_id flattened pull-12 review-cap",
      [cap({ ref: "https:-github.com-acme-widget-pull-12", ref_identity: unv("") })],
      3,
    ],
    [
      "unverified empty item_id URL pull/12 pinned select",
      [
        leg("select", {
          ref: "https://github.com/acme/widget/pull/12",
          pinned: true,
          ref_identity: unv(""),
        }),
      ],
      3,
    ],
    [
      "unverified empty item_id claim naming target #12",
      [cap({ ref: "unrelated", ref_identity: unv("", "acme/widget#12") })],
      3,
    ],
    [
      "unverified empty item_id flattened pull-12 implementation",
      [
        leg("implementation", {
          ref: "https:-github.com-acme-widget-pull-12",
          base: OTHER_BASE,
          head: OTHER_HEAD,
          ref_identity: unv(""),
        }),
      ],
      0,
    ],
  ];
  for (const [name, history, expectPyCode] of colliding)
    fx.runParity(name, history, { expectDefer: true, expectPyCode });
});

void test("class 4: plan-event rows skip natively when non-overlapping and defer on real overlap or collision", () => {
  const { base, head } = fx.mainRepo;
  const unrelated: readonly (readonly [string, Row[]])[] = [
    [
      "local review-cap same repo",
      [cap({ ref: "topic", base, head, ref_identity: localId("topic") })],
    ],
    ["legacy review-cap without ref_identity", [cap({ ref: "topic", base, head })]],
    [
      "local review-round without base/head",
      [leg("review-round", { ref: "topic", result: "clean", ref_identity: localId("topic") })],
    ],
    [
      "local review-round with null base/head",
      [
        leg("review-round", {
          ref: "topic",
          base: null,
          head: null,
          result: "clean",
          ref_identity: localId("topic"),
        }),
      ],
    ],
    [
      "local implementation without base/head",
      [leg("implementation", { ref: "topic", ref_identity: localId("topic") })],
    ],
    [
      "external unverified PR-99 review-round on same base",
      [
        leg("review-round", {
          ref: "PR-99",
          base,
          head,
          result: "clean",
          ref_identity: localId("PR-99", { external: "unverified" }),
        }),
      ],
    ],
    [
      "external unverified PR-99 implementation on same base",
      [
        leg("implementation", {
          ref: "PR-99",
          base,
          head,
          ref_identity: localId("PR-99", { external: "unverified" }),
        }),
      ],
    ],
    [
      "legacy review-round without ref_identity on different base",
      [
        leg("review-round", {
          ref: "old-topic",
          base: OTHER_BASE,
          head: OTHER_HEAD,
          result: "clean",
        }),
      ],
    ],
    [
      "legacy review-round without ref_identity and without base/head",
      [leg("review-round", { ref: "old-topic", result: "clean" })],
    ],
    [
      "legacy implementation without ref_identity on different base",
      [leg("implementation", { ref: "old-topic", base: OTHER_BASE, head: OTHER_HEAD })],
    ],
  ];
  for (const [name, history] of unrelated) fx.runParity(name, history);

  fx.runParity(
    "legacy local implementation on different base beside unverified #12 target",
    [leg("implementation", { ref: "old-topic", base: OTHER_BASE, head: OTHER_HEAD })],
    { ref: "#12" },
  );

  const colliding: readonly (readonly [string, Row[], number?])[] = [
    [
      "legacy local plan overlapping range (clean ref)",
      [
        leg("implementation", { ref: "topic", base, head }),
        leg("review-round", { ref: "topic", base, head, result: "clean" }),
      ],
      3,
    ],
    [
      "legacy local plan overlapping range (unclean hyphen-free ref)",
      [
        leg("implementation", { ref: "topic plan", base, head }),
        leg("review-round", { ref: "topic plan", base, head, result: "clean" }),
      ],
      3,
    ],
    [
      "local plan with external:null overlapping range",
      [
        leg("implementation", {
          ref: "topic",
          base,
          head,
          ref_identity: localId("topic", { external: null }),
        }),
        leg("review-round", {
          ref: "topic",
          base,
          head,
          result: "clean",
          ref_identity: localId("topic", { external: null }),
        }),
      ],
      3,
    ],
    [
      "local review-cap naming target PR-12",
      [cap({ ref: "PR-12", ref_identity: localId("PR-12", { external: "unverified" }) })],
      3,
    ],
  ];
  for (const [name, history, expectPyCode] of colliding)
    fx.runParity(name, history, { expectDefer: true, expectPyCode });

  fx.runParity(
    "target ref with extra route segment defers beside route-number review-cap",
    [cap({ ref: "#99" })],
    { ref: "github.com/acme/pull/99#12", expectDefer: true, expectPyCode: 3 },
  );
});

void test("class 5: own verified GitHub PR non-impl rows and plain unverified receipts skip natively and defer on collision", () => {
  const pr12 = prForge("acme/widget", "12");
  const pr12Pull: Row = { ...pr12, proof: { fetch: "github.com/acme/widget", route: "pull" } };
  const unv12 = unv("12");
  const shadow = [{ reader: "dispatch", current: "same", shadow: "unresolved" }];
  const flatRound = (n: number): Row =>
    leg("review-round", {
      ref: "https:-github.com-acme-widget-pull-12",
      base: OTHER_BASE,
      head: OTHER_HEAD,
      result: "clean",
      run_id: `r-flat-${n}`,
      ref_identity: pr12Pull,
    });

  const unrelated: readonly (readonly [string, Row[]])[] = [
    [
      "own verified select-receipt with cleaned canonical ref",
      [leg("select-receipt", { ref: "github.com-acme-widget#12", ref_identity: pr12 })],
    ],
    [
      "own verified select-receipt with cleaned canonical ref and ref_shadow",
      [
        leg("select-receipt", {
          ref: "github.com-acme-widget#12",
          ref_identity: pr12,
          ref_shadow: shadow,
        }),
      ],
    ],
    [
      "own verified select-floor with cleaned canonical ref",
      [leg("select-floor", { ref: "github.com-acme-widget#12", ref_identity: pr12 })],
    ],
    [
      "own verified select-floor with cleaned canonical ref and ref_shadow",
      [
        leg("select-floor", {
          ref: "github.com-acme-widget#12",
          ref_identity: pr12,
          ref_shadow: shadow,
        }),
      ],
    ],
    [
      "own verified select-receipt with flattened URL ref and route proof",
      [
        leg("select-receipt", {
          ref: "https:-github.com-acme-widget-pull-12",
          ref_identity: pr12Pull,
        }),
      ],
    ],
    ["own verified review-round with flattened URL ref and route proof", [flatRound(1)]],
    [
      "plain unverified select-receipt with cleaned canonical ref below cap",
      [leg("select-receipt", { ref: "github.com-acme-widget#12", ref_identity: unv12 })],
    ],
    [
      "plain unverified select-receipt with #12 and ref_shadow below cap",
      [leg("select-receipt", { ref: "#12", ref_identity: unv12, ref_shadow: shadow })],
    ],
  ];
  for (const [name, history] of unrelated) fx.runParity(name, history);

  const colliding: readonly (readonly [string, Row[], number?])[] = [
    [
      "own verified implementation with flattened URL ref defers for advisory/ref_shadow",
      [
        leg("implementation", {
          ref: "https:-github.com-acme-widget-pull-12",
          base: OTHER_BASE,
          head: OTHER_HEAD,
          ref_identity: pr12Pull,
        }),
      ],
      0,
    ],
    [
      "own select-receipt with mismatched route proof and pin defers",
      [
        leg("select-receipt", {
          ref: "https:-github.com-acme-widget-pull-12",
          pinned: true,
          ref_identity: { ...pr12, proof: { fetch: "github.com/acme/widget", route: "pulls" } },
        }),
      ],
      3,
    ],
    [
      "own verified flattened review-rounds count toward cap beside unverified receipt",
      [
        leg("select-receipt", { ref: "#12", ref_identity: unv12 }),
        flatRound(1),
        flatRound(2),
        flatRound(3),
      ],
      3,
    ],
    [
      "plain unverified select-receipt with #12 and pin defers",
      [leg("select-receipt", { ref: "#12", pinned: true, ref_identity: unv12 })],
      3,
    ],
    [
      "plain unverified select-receipt with cleaned canonical ref and pin defers conservatively",
      [
        leg("select-receipt", {
          ref: "github.com-acme-widget#12",
          pinned: true,
          ref_identity: unv12,
        }),
      ],
    ],
  ];
  for (const [name, history, expectPyCode] of colliding)
    fx.runParity(name, history, { expectDefer: true, expectPyCode });
});
