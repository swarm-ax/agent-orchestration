import assert from "node:assert/strict";
import { test } from "node:test";

import { computeReadyPlan, emptyItem, findOverlaps, lookupByRef, nextClock } from "./entry.ts";
import type { Clock, PlanItem, PlanState } from "./entry.ts";
import { extractPlanPauses, extractPlanRepo, inferPauseRepo } from "./pauses.ts";
import { normalizeRef } from "./queries.ts";

const clock = nextClock("test", 10);

function item(values: Record<string, string>, stamp: Clock = clock): PlanItem {
  return {
    ...emptyItem(),
    fields: Object.fromEntries(
      Object.entries(values).map(([key, value]) => [key, { value, clock: stamp }]),
    ),
  };
}

void test("normalizeRef and lookupByRef match #N, PR-N, owner/repo#N, URLs and case-insensitively", () => {
  assert.equal(normalizeRef("#492")?.key, "#492");
  assert.equal(normalizeRef("pr-492")?.key, "#492");
  assert.equal(normalizeRef("PR#492")?.key, "#492");
  assert.equal(
    normalizeRef("Swarm-AX/Agent-Orchestration#492")?.key,
    "swarm-ax/agent-orchestration#492",
  );
  assert.equal(
    normalizeRef("https://github.com/Swarm-AX/agent-orchestration/pull/492?diff=split")?.key,
    "swarm-ax/agent-orchestration#492",
  );
  assert.equal(
    normalizeRef("https://github.com/org/repo/issues/606#issuecomment-1")?.key,
    "org/repo#606",
  );
  assert.equal(normalizeRef("—"), undefined);
  assert.equal(normalizeRef("[#42](https://github.com/org/repo/pull/42)")?.key, "org/repo#42");
  assert.equal(normalizeRef("[#42](https://github.com/org/repo/pull/42).")?.key, "org/repo#42");

  const state: PlanState = {
    "item-a": item({ state: "pending", item: "Lookup", prIssue: "#492" }),
    "item-b": item({ state: "in progress", item: "Qualified", prIssue: "org/repo#492" }),
    "item-c": item({
      state: "pending",
      item: "Other repo",
      prIssue: "https://github.com/other/repo/pull/492",
    }),
    "item-d": item({ state: "done", item: "PR style", prIssue: "PR-606, #700" }),
  };

  assert.deepEqual(
    lookupByRef(state, "#492").matches.map((match) => match.id),
    ["item-a", "item-b", "item-c"],
  );
  assert.deepEqual(
    lookupByRef(state, "PR-492").matches.map((match) => match.id),
    ["item-a", "item-b", "item-c"],
  );
  assert.deepEqual(
    lookupByRef(state, "org/repo#492").matches.map((match) => match.id),
    ["item-b"],
  );
  assert.deepEqual(
    lookupByRef(state, "org/repo#492", undefined, "org/repo").matches.map((match) => match.id),
    ["item-a", "item-b"],
  );
  assert.deepEqual(
    lookupByRef(state, "other/beta#492", undefined, "org/repo").matches.map((match) => match.id),
    [],
  );
  assert.deepEqual(
    lookupByRef(state, "#492", undefined, "org/repo").matches.map((match) => match.id),
    ["item-a", "item-b"],
  );
  assert.deepEqual(
    lookupByRef(state, "https://github.com/other/repo/issues/492").matches.map((match) => match.id),
    ["item-c"],
  );
  assert.deepEqual(
    lookupByRef(
      state,
      "https://github.com/other/repo/issues/492",
      undefined,
      "other/repo",
    ).matches.map((match) => match.id),
    ["item-a", "item-c"],
  );
  assert.deepEqual(
    lookupByRef(state, "#606").matches.map((match) => match.id),
    ["item-d"],
  );
  assert.deepEqual(
    lookupByRef(state, "ITEM-B").matches.map((match) => match.id),
    ["item-b"],
  );
  assert.deepEqual(lookupByRef(state, "#999").matches, []);
});

void test("computeReadyPlan orders ready items by critical path length and surfaces overlaps", () => {
  const state: PlanState = {
    leaf: item({ state: "pending", item: "Standalone", prIssue: "org/repo#10" }),
    root: item({ state: "pending", item: "Start of chain", prIssue: "#10" }),
    mid: item({ state: "pending", item: "Middle", after: "root" }),
    end: item({ state: "pending", item: "End", after: "mid" }),
    other: item({ state: "pending", item: "Other repo", prIssue: "other/repo#10" }),
    finished: item({ state: "done", item: "Done", prIssue: "org/repo#10" }),
  };

  const advisory = computeReadyPlan(
    state,
    ["leaf", "root", "mid", "end", "other", "finished"],
    "advisory",
  );
  assert.deepEqual(
    advisory.ready.map((entry) => entry.id),
    ["root", "leaf", "other"],
  );
  assert.equal(advisory.ready[0]?.criticalPath, 2);
  assert.equal(advisory.hasCycle, false);
  assert.equal(advisory.blockedByOverlap, false);
  assert.deepEqual(advisory.overlaps, [
    { key: "org/repo#10", items: ["leaf", "root"] },
    { key: "other/repo#10", items: ["root", "other"] },
  ]);

  assert.deepEqual(findOverlaps(state, undefined, "off"), []);

  const hold = computeReadyPlan(state, undefined, "hold");
  assert.equal(hold.blockedByOverlap, true);
  assert.deepEqual(hold.overlaps, [
    { key: "org/repo#10", items: ["leaf", "root"] },
    { key: "other/repo#10", items: ["root", "other"] },
  ]);
});

void test("Markdown links extract destination URLs for lookup and overlap detection", () => {
  const state: PlanState = {
    linked: item({
      state: "pending",
      item: "Linked PR",
      prIssue: "[#42](https://github.com/org/repo/pull/42)",
    }),
    plain: item({ state: "pending", item: "Plain ref", prIssue: "org/repo#42" }),
    other: item({
      state: "pending",
      item: "Other repo",
      prIssue: "[#42](https://github.com/other/repo/issues/42)",
    }),
  };

  assert.deepEqual(
    lookupByRef(state, "org/repo#42").matches.map((match) => match.id),
    ["linked", "plain"],
  );
  assert.deepEqual(findOverlaps(state, ["linked", "plain", "other"], "advisory"), [
    { key: "org/repo#42", items: ["linked", "plain"] },
  ]);
});

void test("computeReadyPlan handles 1,500-item chain iteratively without stack overflow", () => {
  const count = 1500;
  const order: string[] = [];
  const state: PlanState = {};
  for (let i = 0; i < count; i += 1) {
    const id = `n${i}`;
    order.push(id);
    state[id] = item({
      state: "pending",
      item: `Step ${i}`,
      ...(i > 0 ? { after: `n${i - 1}` } : {}),
    });
  }
  const result = computeReadyPlan(state, order, "off");
  assert.deepEqual(
    result.ready.map((entry) => entry.id),
    ["n0"],
  );
  assert.equal(result.ready[0]?.criticalPath, count - 1);
  assert.equal(result.hasCycle, false);
});

void test("computeReadyPlan excludes item-paused and plan-paused rows", () => {
  const state: PlanState = {
    "open-row": item({ state: "pending", item: "Open", prIssue: "#1" }),
    "paused-row": item({ state: "pending", item: "Paused", prIssue: "#2" }),
  };
  const itemPaused = computeReadyPlan(state, ["open-row", "paused-row"], "off", {
    planPaused: false,
    items: ["paused-row"],
    refs: [],
  });
  assert.deepEqual(
    itemPaused.ready.map((entry) => entry.id),
    ["open-row"],
  );
  assert.deepEqual(itemPaused.paused, ["paused-row"]);
  assert.equal(itemPaused.planPaused, false);

  const planPaused = computeReadyPlan(state, ["open-row", "paused-row"], "off", {
    planPaused: true,
    items: [],
    refs: [],
  });
  assert.deepEqual(planPaused.ready, []);
  assert.deepEqual(planPaused.paused, ["open-row", "paused-row"]);
  assert.equal(planPaused.planPaused, true);
});

void test("extractPlanRepo matches Python _plan_fields and ignores fenced examples", () => {
  assert.equal(extractPlanRepo("## Current state\nRepo: acme/alpha\n"), "acme/alpha");
  assert.equal(extractPlanRepo("## Current state\n- Repo: acme/alpha\n"), "acme/alpha");
  assert.equal(extractPlanRepo("## Current state\nFoRgE RePo: acme/alpha\n"), "acme/alpha");
  assert.equal(extractPlanRepo("## Current state\n**Repo:** `acme/alpha`\n"), "acme/alpha");
  assert.equal(extractPlanRepo("# Plan\nRepo: acme/alpha\n\n## Current state\n"), "acme/alpha");
  assert.equal(
    extractPlanRepo("# Plan\n### Repository\n- acme/alpha\n\n## Current state\n"),
    "acme/alpha",
  );
  assert.equal(
    extractPlanRepo("## Current state\nRepo: acme/alpha\n```md\nRepo: other/beta\n```\n"),
    "acme/alpha",
  );
  assert.equal(extractPlanRepo("## Current state\n```md\nRepo: other/beta\n```\n"), undefined);
  assert.equal(
    extractPlanRepo("## Current state\nRepo: acme/alpha\nRepo: placeholder\n"),
    undefined,
  );
  assert.equal(
    extractPlanRepo("## Current state\nRepo: acme/alpha\nRepo: _other/beta\n"),
    undefined,
  );
  assert.equal(extractPlanRepo("## Current state\nRepo: acme/alpha\nRepo: acme/..\n"), undefined);
  assert.deepEqual(
    lookupByRef(
      { "local-row": item({ state: "pending", item: "Local", prIssue: "#42" }) },
      "acme/alpha#42",
      ["local-row"],
      extractPlanRepo("## Current state\nRepo: acme/alpha\nRepo: _other/beta\n"),
    ).matches,
    [],
  );
  const indentedText = [
    "## Current state",
    "Repo: acme/alpha",
    "  ## Later",
    "Repo: other/beta",
    '<!-- orch:paused {"item paused-row": "indented heading does not end section"} -->',
    "",
  ].join("\n");
  assert.equal(extractPlanRepo(indentedText), "other/beta");
  assert.deepEqual(extractPlanPauses(indentedText).items, ["paused-row"]);
});

void test("extractPlanPauses uses fence-aware suffixed Current state bounds and inferPauseRepo", () => {
  const plan = [
    "# Plan",
    "```md",
    "## Current state",
    '<!-- orch:paused {"plan": "example"} -->',
    "```",
    "## Current state (rewrite in place)",
    "```md",
    '<!-- orch:paused {"item open-row": "fenced"} -->',
    "```",
    '<!-- orch:paused {"item paused-row": "real pause"} -->',
    "# Another top-level section",
    '<!-- orch:paused {"item open-row": "outside section"} -->',
    "",
  ].join("\n");
  assert.deepEqual(extractPlanPauses(plan), {
    planPaused: false,
    items: ["paused-row"],
    refs: [],
  });

  const inferredText = [
    "## Current state",
    "| ID | Item | State | PR / issue | Needs owner |",
    "| --- | --- | --- | --- | --- |",
    "| paused-row | Paused | pending | #42 | no |",
    "| open-row | Open | pending | acme/alpha#43 | no |",
    '<!-- orch:paused {"ref acme/alpha#42": "Owner pause"} -->',
    "",
  ].join("\n");
  const pauseRepo = inferPauseRepo(inferredText, extractPlanRepo(inferredText));
  assert.equal(pauseRepo, "acme/alpha");
  const inferredState: PlanState = {
    "paused-row": item({ state: "pending", item: "Paused", prIssue: "#42" }),
    "open-row": item({ state: "pending", item: "Open", prIssue: "acme/alpha#43" }),
  };
  const ready = computeReadyPlan(
    inferredState,
    ["paused-row", "open-row"],
    "off",
    extractPlanPauses(inferredText),
    pauseRepo,
  );
  assert.deepEqual(
    ready.ready.map((entry) => entry.id),
    ["open-row"],
  );
  assert.deepEqual(ready.paused, ["paused-row"]);

  const shorthandState: PlanState = {
    "paused-row": item({ state: "pending", item: "Paused", prIssue: "github.com/acme/alpha#42" }),
    "open-row": item({ state: "pending", item: "Open", prIssue: "#43" }),
  };
  const shorthandReady = computeReadyPlan(
    shorthandState,
    ["paused-row", "open-row"],
    "off",
    { planPaused: false, items: [], refs: ["acme/alpha#42"] },
    "acme/alpha",
  );
  assert.deepEqual(
    shorthandReady.ready.map((entry) => entry.id),
    ["open-row"],
  );
  assert.deepEqual(shorthandReady.paused, ["paused-row"]);

  const spacedText = [
    "## Current state",
    "| ID | Item | State | PR / issue | Needs owner |",
    "| --- | --- | --- | --- | --- |",
    "| paused-row | Paused | pending | #42 | no |",
    "| open-row | Open | pending | acme/alpha #43 | no |",
    '<!-- orch:paused {"ref acme/alpha#42": "Owner pause"} -->',
    "",
  ].join("\n");
  const spacedRepo = inferPauseRepo(spacedText, extractPlanRepo(spacedText));
  assert.equal(spacedRepo, "acme/alpha");
  const spacedReady = computeReadyPlan(
    {
      "paused-row": item({ state: "pending", item: "Paused", prIssue: "#42" }),
      "open-row": item({ state: "pending", item: "Open", prIssue: "acme/alpha #43" }),
    },
    ["paused-row", "open-row"],
    "off",
    extractPlanPauses(spacedText),
    spacedRepo,
  );
  assert.deepEqual(
    spacedReady.ready.map((entry) => entry.id),
    ["open-row"],
  );
  assert.deepEqual(spacedReady.paused, ["paused-row"]);

  const multiRepoReady = computeReadyPlan(
    {
      "paused-row": item({ state: "pending", item: "Paused", prIssue: "#42" }),
      "open-row": item({ state: "pending", item: "Open", prIssue: "acme/alpha#42" }),
      "other-row": item({ state: "pending", item: "Other", prIssue: "other/beta#42" }),
    },
    ["paused-row", "open-row", "other-row"],
    "off",
    { planPaused: false, items: [], refs: ["#42"] },
    undefined,
  );
  assert.deepEqual(
    multiRepoReady.ready.map((entry) => entry.id),
    ["open-row", "other-row"],
  );
  assert.deepEqual(multiRepoReady.paused, ["paused-row"]);

  const spacedGithubText = [
    "## Current state",
    "| ID | Item | State | PR / issue | Needs owner |",
    "| --- | --- | --- | --- | --- |",
    "| paused-row | Paused | pending | #42 | no |",
    "| open-row | Open | pending | acme/alpha#43 | no |",
    "| other-row | Other | pending | github.com/other/beta #44 | no |",
    '<!-- orch:paused {"ref acme/alpha#42": "Owner pause"} -->',
    "",
  ].join("\n");
  const spacedGithubRepo = inferPauseRepo(spacedGithubText, extractPlanRepo(spacedGithubText));
  assert.equal(spacedGithubRepo, "acme/alpha");
  const spacedGithubReady = computeReadyPlan(
    {
      "paused-row": item({ state: "pending", item: "Paused", prIssue: "#42" }),
      "open-row": item({ state: "pending", item: "Open", prIssue: "acme/alpha#43" }),
      "other-row": item({ state: "pending", item: "Other", prIssue: "github.com/other/beta #44" }),
    },
    ["paused-row", "open-row", "other-row"],
    "off",
    extractPlanPauses(spacedGithubText),
    spacedGithubRepo,
  );
  assert.deepEqual(
    spacedGithubReady.ready.map((entry) => entry.id),
    ["open-row", "other-row"],
  );
  assert.deepEqual(spacedGithubReady.paused, ["paused-row"]);

  const dotDotText = [
    "## Current state",
    "| ID | Item | State | PR / issue | Needs owner |",
    "| --- | --- | --- | --- | --- |",
    "| paused-row | Paused | pending | #42 | no |",
    "| open-row | Open | pending | acme/..#43 | no |",
    '<!-- orch:paused {"ref acme/..#42": "Owner pause"} -->',
    "",
  ].join("\n");
  const dotDotRepo = inferPauseRepo(dotDotText, extractPlanRepo(dotDotText));
  assert.equal(dotDotRepo, "acme/..");
  assert.equal(extractPlanRepo("## Current state\nRepo: acme/..\n"), undefined);
  const dotDotReady = computeReadyPlan(
    {
      "paused-row": item({ state: "pending", item: "Paused", prIssue: "#42" }),
      "open-row": item({ state: "pending", item: "Open", prIssue: "acme/..#43" }),
    },
    ["paused-row", "open-row"],
    "off",
    extractPlanPauses(dotDotText),
    dotDotRepo,
  );
  assert.deepEqual(
    dotDotReady.ready.map((entry) => entry.id),
    ["open-row"],
  );
  assert.deepEqual(dotDotReady.paused, ["paused-row"]);

  const spacedRefState: PlanState = {
    "local-row": item({ state: "pending", item: "Local", prIssue: "acme/alpha #42" }),
  };
  assert.deepEqual(
    lookupByRef(spacedRefState, "other/beta#42", ["local-row"], "other/beta").matches,
    [],
  );
  assert.deepEqual(
    lookupByRef(spacedRefState, "acme/alpha#42", ["local-row"], "other/beta").matches.map(
      (m) => m.id,
    ),
    ["local-row"],
  );
  const spacedRefPause = computeReadyPlan(
    spacedRefState,
    ["local-row"],
    "off",
    { planPaused: false, items: [], refs: ["acme/alpha#42"] },
    "other/beta",
    "other/beta",
  );
  assert.deepEqual(spacedRefPause.ready, []);
  assert.deepEqual(spacedRefPause.paused, ["local-row"]);
  const spacedRefBarePause = computeReadyPlan(
    spacedRefState,
    ["local-row"],
    "off",
    { planPaused: false, items: [], refs: ["#42"] },
    "other/beta",
    "other/beta",
  );
  assert.deepEqual(
    spacedRefBarePause.ready.map((entry) => entry.id),
    ["local-row"],
  );
  assert.deepEqual(spacedRefBarePause.paused, []);

  const mdLabelText = [
    "## Current state",
    "| ID | Item | State | PR / issue | Needs owner |",
    "| --- | --- | --- | --- | --- |",
    "| paused-row | Paused | pending | #42 | no |",
    "| open-row | Open | pending | [acme/alpha#43](https://github.com/other/beta/issues/43) | no |",
    '<!-- orch:paused {"ref other/beta#42": "Owner pause"} -->',
    "",
  ].join("\n");
  const mdLabelRepo = inferPauseRepo(mdLabelText, extractPlanRepo(mdLabelText));
  assert.equal(mdLabelRepo, "other/beta");
  const mdLabelReady = computeReadyPlan(
    {
      "paused-row": item({ state: "pending", item: "Paused", prIssue: "#42" }),
      "open-row": item({
        state: "pending",
        item: "Open",
        prIssue: "[acme/alpha#43](https://github.com/other/beta/issues/43)",
      }),
    },
    ["paused-row", "open-row"],
    "off",
    extractPlanPauses(mdLabelText),
    mdLabelRepo,
  );
  assert.deepEqual(
    mdLabelReady.ready.map((entry) => entry.id),
    ["open-row"],
  );
  assert.deepEqual(mdLabelReady.paused, ["paused-row"]);

  assert.deepEqual(
    findOverlaps(
      {
        "local-row": item({ state: "pending", item: "Local", prIssue: "#42" }),
        "other-row": item({ state: "pending", item: "Other", prIssue: "other/beta#42" }),
      },
      ["local-row", "other-row"],
      "hold",
      "acme/alpha",
    ),
    [],
  );

  for (const literal of [
    "acme/alpha#42draft",
    "acme/alpha#42único",
    "acme/alpha#42-foo",
    "acme/alpha#42-#45",
    "acme/alpha#42–#45",
  ]) {
    assert.deepEqual(
      lookupByRef(
        { "prefix-row": item({ state: "pending", item: "Prefix", prIssue: literal }) },
        "acme/alpha#42",
        ["prefix-row"],
        "acme/alpha",
      ).matches,
      [],
      literal,
    );
  }
  for (const cell of [
    "acme/alpha #42 - 2026",
    "acme/alpha #42 — 2026",
    "github.com/acme/alpha#42 - 2026",
    "(acme/alpha#42 - 2026)",
    "acme/alpha #42 - #45",
  ]) {
    assert.deepEqual(
      lookupByRef(
        { "local-row": item({ state: "pending", item: "Local", prIssue: cell }) },
        "acme/alpha#42",
        ["local-row"],
        "other/beta",
      ).matches.map((m) => m.id),
      ["local-row"],
      cell,
    );
    assert.deepEqual(
      lookupByRef(
        { "local-row": item({ state: "pending", item: "Local", prIssue: cell }) },
        "other/beta#42",
        ["local-row"],
        "other/beta",
      ).matches,
      [],
      cell,
    );
  }
  assert.deepEqual(
    lookupByRef(
      {
        "list-row": item({
          state: "pending",
          item: "List",
          prIssue: "acme/alpha#42, acme/alpha#43",
        }),
      },
      "acme/alpha#42",
      ["list-row"],
      "acme/alpha",
    ).matches.map((m) => m.id),
    ["list-row"],
  );

  const urlLabelText = [
    "## Current state",
    "| ID | Item | State | PR / issue | Needs owner |",
    "| --- | --- | --- | --- | --- |",
    "| bare-row | Bare | pending | #42 | no |",
    "| qualified-row | Qualified | pending | other/beta#42 | no |",
    "| link-row | Link | pending | [https://github.com/acme/alpha/issues/43](https://github.com/other/beta/issues/43) | no |",
    '<!-- orch:paused {"ref #42": "Owner pause"} -->',
    "",
  ].join("\n");
  assert.equal(inferPauseRepo(urlLabelText, extractPlanRepo(urlLabelText)), undefined);
  const urlLabelReady = computeReadyPlan(
    {
      "bare-row": item({ state: "pending", item: "Bare", prIssue: "#42" }),
      "qualified-row": item({ state: "pending", item: "Qualified", prIssue: "other/beta#42" }),
    },
    ["bare-row", "qualified-row"],
    "off",
    extractPlanPauses(urlLabelText),
    inferPauseRepo(urlLabelText, extractPlanRepo(urlLabelText)),
  );
  assert.deepEqual(
    urlLabelReady.ready.map((entry) => entry.id),
    ["qualified-row"],
  );
  assert.deepEqual(urlLabelReady.paused, ["bare-row"]);
});
