import assert from "node:assert/strict";
import { test } from "node:test";

import { parseYaml, type YamlMap } from "../core/yaml.ts";
import {
  claimKey,
  evaluate,
  type ConversationRow,
  type EvaluatorInput,
  type PlanInput,
} from "./entry.ts";
import { hasAvailableProvider, pendingResumeRefs } from "./settings.ts";

const NOW_14 = "2026-12-29T01:14:00Z";
const NOW_15 = "2026-12-29T01:15:00Z";
const NOW_19 = "2026-12-29T01:19:00Z";
const NOW_20 = "2026-12-29T01:20:00Z";
const AT_00 = "2026-12-29T01:00:00Z";
const AT_ACTIVE = "2026-12-29T01:30:00Z";
const NOW_AFTER_ACTIVE = "2026-12-29T01:46:00Z";

function extRow(
  id: string,
  at: string = AT_00,
  waitingOn: "work" | "external" | null = "external",
): ConversationRow {
  return {
    id,
    status: "waiting",
    last_run_outcome: "unknown",
    last_activity_at: at,
    pending_background_work: true,
    ...(waitingOn === null ? {} : { waiting_on: waitingOn }),
  };
}

function baseInput(
  plans: PlanInput[],
  threads: ConversationRow[],
  overrides: Partial<EvaluatorInput> = {},
): EvaluatorInput {
  return {
    now: NOW_15,
    day: "2026-12-29",
    stall: { minutes: 60 },
    hasAvailableProvider: true,
    plans,
    threads,
    ...overrides,
  };
}

function ownPlan(items: PlanInput["items"], over: Partial<PlanInput> = {}): PlanInput {
  return { slug: "lane-a", owner: "owner-a", holds: [], planHeld: false, items, ...over };
}

void test("waiting-external: active child (waiting_on: work) emits no notice", () => {
  const plan = ownPlan([
    { id: "I1", state: "in progress", needs: false, threads: ["w1"] },
    { id: "I2", state: "pending", needs: false, threads: [] },
  ]);
  const res = evaluate(
    baseInput([plan], [extRow("owner-a", AT_00, "work"), extRow("w1", AT_00, "work")]),
  );
  assert.equal(res.wake, false);
  assert.deepEqual(res.alerts, []);
});

void test("waiting-external: external wait without kind emits no notice", () => {
  const plan = ownPlan([{ id: "I2", state: "pending", needs: false, threads: [] }]);
  const res = evaluate(baseInput([plan], [extRow("owner-a", AT_00, null)]));
  assert.equal(res.wake, false);
  assert.deepEqual(res.alerts, []);
});

void test("waiting-external: own plan fires at >= 15 min with ready item, not at 14 min", () => {
  const plan = ownPlan([
    { id: "I1", state: "in progress", needs: false, threads: ["w1"] },
    { id: "I2", state: "pending", needs: false, threads: [] },
  ]);
  const threads = [extRow("owner-a"), extRow("w1", AT_00, "work")];
  assert.equal(evaluate(baseInput([plan], threads, { now: NOW_14 })).wake, false);

  const late = evaluate(baseInput([plan], threads, { now: NOW_15 }));
  assert.equal(late.wake, true);
  assert.equal(late.alerts.length, 1);
  const alert = late.alerts[0];
  assert.ok(alert !== undefined);
  assert.equal(alert.classification, "waiting-external");
  assert.equal(alert.thread, "owner-a");
  assert.equal(alert.plan, "lane-a");
  assert.equal(alert.item, "I2");
  assert.equal(alert.stall_minutes, 15);
  assert.equal(late.decisions.length, 1);
  assert.equal(late.decisions[0]?.includes("lane-a/I2"), true);
  assert.equal(late.decisions[0].includes("owner-a"), true);
});

void test("waiting-external: own plan with 0 ready items emits no notice", () => {
  const cases: PlanInput[] = [
    ownPlan([
      { id: "I1", state: "in progress", needs: false, threads: [] },
      { id: "I2", state: "pending", needs: false, threads: [], after: ["I1"] },
    ]),
    ownPlan([{ id: "I2", state: "pending", needs: true, threads: [] }]),
    ownPlan([{ id: "I2", state: "pending", needs: false, threads: [], held: true }]),
    ownPlan([{ id: "I2", state: "pending", needs: false, threads: [] }], { planHeld: true }),
    ownPlan([{ id: "I2", state: "pending", needs: false, threads: [] }], { reserved: ["I2"] }),
    ownPlan([{ id: "I2", state: "pending", needs: false, threads: [] }], {
      dispatchUnreadable: true,
    }),
  ];
  for (const plan of cases) {
    const res = evaluate(baseInput([plan], [extRow("owner-a")]));
    assert.deepEqual(
      res.alerts.filter((a) => a.classification === "waiting-external"),
      [],
    );
  }
});

void test("waiting-external: own plan fires when After is done and sibling item named 'resume' is held", () => {
  const plan = ownPlan([
    { id: "resume", state: "pending", needs: false, threads: [], held: true },
    { id: "I1", state: "done", needs: false, threads: [] },
    { id: "I2", state: "pending", needs: false, threads: [], after: ["I1"] },
  ]);
  const res = evaluate(baseInput([plan], [extRow("owner-a")]));
  assert.equal(res.wake, true);
  assert.equal(res.alerts[0]?.item, "I2");
});

void test("waiting-external: coordinator rows use 20 min for 1 open row and 15 min for 2+ open rows", () => {
  const oneRow = ownPlan([{ id: "I1", state: "in progress", needs: false, threads: ["coord-1"] }]);
  assert.equal(evaluate(baseInput([oneRow], [extRow("coord-1")], { now: NOW_19 })).wake, false);
  const at20 = evaluate(baseInput([oneRow], [extRow("coord-1")], { now: NOW_20 }));
  assert.equal(at20.wake, true);
  assert.equal(at20.alerts[0]?.stall_minutes, 20);
  assert.equal(at20.alerts[0].thread, "coord-1");

  const twoRows = ownPlan([
    { id: "I1", state: "in progress", needs: false, threads: ["coord-1"] },
    { id: "I2", state: "in progress", needs: false, threads: ["coord-1"] },
  ]);
  assert.equal(evaluate(baseInput([twoRows], [extRow("coord-1")], { now: NOW_14 })).wake, false);
  const at15 = evaluate(baseInput([twoRows], [extRow("coord-1")], { now: NOW_15 }));
  assert.equal(at15.wake, true);
  assert.equal(at15.alerts[0]?.stall_minutes, 15);
});

void test("waiting-external: coordinator row suppressed by Needs owner, held, or planHeld", () => {
  const cases: PlanInput[] = [
    ownPlan([{ id: "I1", state: "in progress", needs: true, threads: ["coord-1"] }]),
    ownPlan([{ id: "I1", state: "in progress", needs: false, threads: ["coord-1"], held: true }]),
    ownPlan([{ id: "I1", state: "in progress", needs: false, threads: ["coord-1"] }], {
      planHeld: true,
    }),
  ];
  for (const plan of cases) {
    assert.deepEqual(
      evaluate(baseInput([plan], [extRow("coord-1")], { now: NOW_20 })).alerts.filter(
        (a) => a.classification === "waiting-external",
      ),
      [],
    );
  }
});

void test("waiting-external: hasAvailableProvider respects status, expiry, avoid, pay_per_use, and groups", () => {
  const plan = ownPlan([{ id: "I2", state: "pending", needs: false, threads: [] }]);
  assert.equal(
    evaluate(baseInput([plan], [extRow("owner-a")], { hasAvailableProvider: false })).wake,
    false,
  );
  const nowMs = Date.parse(NOW_15);
  const check = (yaml: string) => hasAvailableProvider(parseYaml(yaml) as YamlMap, nowMs);

  assert.equal(check("preferences: {}"), false);
  assert.equal(
    check(`
providers:
  - id: p1
    status: exhausted
    exhausted_until: 2026-12-29T05:00:00Z
`),
    false,
  );
  assert.equal(
    check(`
providers:
  - id: p1
    status: exhausted
    exhausted_until: 2026-12-29T01:00:00Z
`),
    true,
  );
  assert.equal(
    check(`
preferences:
  pay_per_use: never
providers:
  - id: p1
    status: ok
    policy: avoid
  - id: p2
    status: ok
    pay_per_use: true
`),
    false,
  );
  assert.equal(
    check(`
preferences:
  pay_per_use: ask
providers:
  - id: p1
    status: ok
    pay_per_use: true
`),
    false,
  );
  assert.equal(
    check(`
preferences:
  pay_per_use: allow
providers:
  - id: p1
    status: ok
    pay_per_use: true
`),
    true,
  );
  assert.equal(
    check(`
providers:
  - id: p1
    status: ok
    groups:
      - name: g1
        status: exhausted
        exhausted_until: 2026-12-29T05:00:00Z
      - name: g2
        status: ok
        policy: avoid
`),
    false,
  );
  assert.equal(
    check(`
providers:
  - id: p1
    status: ok
    groups:
      - name: g1
        status: exhausted
        exhausted_until: 2026-12-29T05:00:00Z
      - name: g2
        status: low
`),
    true,
  );
});

void test("waiting-external: dedup persists across midnight for same (thread, last_activity_at)", () => {
  const plan = ownPlan([{ id: "I2", state: "pending", needs: false, threads: [] }]);
  const first = evaluate(baseInput([plan], [extRow("owner-a", AT_00)]));
  const firstAlert = first.alerts[0];
  assert.ok(firstAlert !== undefined);
  const key = claimKey(firstAlert);
  assert.equal(key, '[null, "waiting-external", "owner-a", "2026-12-29T01:00:00Z"]');
  assert.equal(first.days[key], "2026-12-29");

  const nextDay = evaluate(
    baseInput([plan], [extRow("owner-a", AT_00)], {
      claimed: first.days,
      day: "2026-12-30",
      now: "2026-12-30T01:00:00Z",
    }),
  );
  assert.equal(nextDay.wake, false);
  assert.equal(nextDay.days[key], "2026-12-29");

  const newActivity = evaluate(
    baseInput([plan], [extRow("owner-a", AT_ACTIVE)], {
      claimed: first.days,
      now: NOW_AFTER_ACTIVE,
    }),
  );
  assert.equal(newActivity.wake, true);
  const newAlert = newActivity.alerts[0];
  assert.ok(newAlert !== undefined);
  assert.equal(claimKey(newAlert), '[null, "waiting-external", "owner-a", "2026-12-29T01:30:00Z"]');
});

void test("waiting-external: owner literally named 'waiting-external' still re-alerts failed worker across midnight", () => {
  const plan: PlanInput = {
    slug: "lane-w",
    owner: "waiting-external",
    planHeld: false,
    items: [{ id: "I1", state: "in progress", needs: false, threads: ["w-fail"] }],
  };
  const failed: ConversationRow = {
    id: "w-fail",
    status: "idle",
    last_run_outcome: "failed",
    last_activity_at: AT_00,
  };
  const day1 = evaluate(baseInput([plan], [failed], { day: "2026-12-29" }));
  assert.equal(day1.selected.length, 1);
  const key = day1.selected[0]?.key ?? "";
  assert.equal(key, '["waiting-external", "w-fail"]');

  const day2 = evaluate(
    baseInput([plan], [failed], {
      claimed: day1.days,
      day: "2026-12-30",
      now: "2026-12-30T01:00:00Z",
    }),
  );
  assert.equal(day2.selected.length, 1);
  assert.equal(day2.alerts[0]?.classification, "failed");
});

void test("waiting-external: ownerless plan does not claim or steal coordinator notice", () => {
  const ownerless: PlanInput = {
    slug: "a-ownerless",
    owner: null,
    planHeld: false,
    items: [{ id: "I1", state: "in progress", needs: false, threads: ["coord-1"] }],
  };
  const alone = evaluate(baseInput([ownerless], [extRow("coord-1")], { now: NOW_20 }));
  assert.deepEqual(alone.alerts, []);
  assert.deepEqual(alone.days, {});

  const owned: PlanInput = {
    slug: "z-owned",
    owner: "owner-z",
    planHeld: false,
    items: [{ id: "I1", state: "in progress", needs: false, threads: ["coord-1"] }],
  };
  const both = evaluate(baseInput([ownerless, owned], [extRow("coord-1")], { now: NOW_20 }));
  assert.equal(both.alerts.length, 1);
  assert.equal(both.alerts[0]?.plan, "z-owned");
  assert.equal(both.alerts[0].owning_thread, "owner-z");
});

void test("waiting-external: clock moving backwards emits no notice", () => {
  const plan = ownPlan([{ id: "I2", state: "pending", needs: false, threads: [] }]);
  assert.equal(
    evaluate(baseInput([plan], [extRow("owner-a", AT_ACTIVE)], { now: NOW_15 })).wake,
    false,
  );
});

void test("waiting-external: pendingResumeRefs reads only kind === resume and expires like orch_followups", () => {
  const assets = parseYaml(`
followups:
  - kind: resume
    ref: "PR #42"
  - kind: note
    ref: "PR #99"
  - kind: resume
    ref: "  o/r#7  "
  - kind: resume
    ref: ""
`) as YamlMap;
  const refs = pendingResumeRefs(assets);
  assert.deepEqual([...refs].sort(), ["PR #42", "o/r#7"]);

  // F1: default expire_after_days is 7; counterexample from round 1 review.
  const expired = parseYaml(`
followups:
  - kind: resume
    ref: "own"
    recorded_at: "2026-01-01T00:00:00+00:00"
  - kind: resume
    ref: "fresh"
    recorded_at: "2026-12-25T00:00:00+00:00"
`) as YamlMap;
  assert.deepEqual([...pendingResumeRefs(expired, Date.parse(NOW_15))].sort(), ["fresh"]);

  const noExpiry = parseYaml(`
preferences:
  followups:
    expire_after_days: 0
followups:
  - kind: resume
    ref: "own"
    recorded_at: "2026-01-01T00:00:00+00:00"
`) as YamlMap;
  assert.deepEqual([...pendingResumeRefs(noExpiry, Date.parse(NOW_15))], ["own"]);
});

void test("waiting-external: R1 bare label cells match label, qualified, and URL resume refs", () => {
  const suppressed = (resumeRefs: string[], prIssue: string, repo: string | null = "o/r") => {
    const plan = ownPlan([{ id: "I2", state: "pending", needs: false, threads: [], prIssue }], {
      repo,
    });
    const res = evaluate(
      baseInput([plan], [extRow("owner-a")], { resumeRefs: new Set(resumeRefs) }),
    );
    return res.alerts.filter((a) => a.classification === "waiting-external").length === 0;
  };

  // Five table rows from round 1 review report (R1).
  assert.equal(suppressed(["#42"], "#42"), true);
  assert.equal(suppressed(["PR #42"], "PR #42"), true);
  assert.equal(suppressed(["PR #42"], "#42"), true);
  assert.equal(suppressed(["o/r#42"], "#42", "o/r"), true);
  assert.equal(suppressed(["https://github.com/o/r/pull/42"], "#42", "o/r"), true);

  // Kind, repo, and host guards on bare cells.
  assert.equal(suppressed(["PR #42"], "issue #42"), false);
  assert.equal(suppressed(["issue #42"], "PR #42"), false);
  assert.equal(suppressed(["o/r#42"], "#42", "other/r"), false);
  assert.equal(suppressed(["https://github.com/o/r/pull/42"], "#42", null), false);
  assert.equal(suppressed(["https://gitlab.com/o/r/pull/42"], "#42", "o/r"), false);
});

void test("waiting-external: F3 claiming a new key prunes older keys for the same thread only", () => {
  const plan = ownPlan([{ id: "I2", state: "pending", needs: false, threads: [] }]);
  const otherKey = '[null, "waiting-external", "other-thread", "2026-12-01T00:00:00Z"]';
  const oldKey = '[null, "waiting-external", "owner-a", "2026-12-28T00:00:00Z"]';
  const res = evaluate(
    baseInput([plan], [extRow("owner-a", AT_00)], {
      claimed: { [oldKey]: "2026-12-28", [otherKey]: "2026-12-01" },
    }),
  );
  assert.equal(res.wake, true);
  const newKey = '[null, "waiting-external", "owner-a", "2026-12-29T01:00:00Z"]';
  assert.equal(res.days[newKey], "2026-12-29");
  assert.equal(res.days[oldKey], undefined);
  assert.equal(res.days[otherKey], "2026-12-01");
});

void test("waiting-external: RESUME_LABEL, RESUME_MULTILINK, RESUME_PREFIX, RESUME_QUALIFIED_REF, host and kind", () => {
  const suppressed = (resumeRefs: string[], prIssue: string, repo = "o/r") => {
    const plan = ownPlan([{ id: "I2", state: "pending", needs: false, threads: [], prIssue }], {
      repo,
    });
    const res = evaluate(
      baseInput([plan], [extRow("owner-a")], { resumeRefs: new Set(resumeRefs) }),
    );
    return res.alerts.filter((a) => a.classification === "waiting-external").length === 0;
  };

  // RESUME_LABEL: bare labels match linked ref number (and kind when specified)
  assert.equal(suppressed(["PR #42"], "https://github.com/o/r/pull/42"), true);
  assert.equal(suppressed(["PR 42"], "https://github.com/o/r/pull/42"), true);
  assert.equal(suppressed(["pull #42"], "https://github.com/o/r/pull/42"), true);
  assert.equal(suppressed(["#42"], "https://github.com/o/r/pull/42"), true);
  assert.equal(suppressed(["#42"], "https://github.com/o/r/issues/42"), true);
  assert.equal(suppressed(["issue #42"], "https://github.com/o/r/issues/42"), true);
  assert.equal(suppressed(["PR #42"], "o/r#42"), true);
  assert.equal(suppressed(["issue #42"], "o/r#42"), true);
  assert.equal(suppressed(["#42"], "o/r#42"), true);
  assert.equal(suppressed(["PR #42"], "https://github.com/o/r/issues/42"), false);
  assert.equal(suppressed(["issue #42"], "https://github.com/o/r/pull/42"), false);

  // RESUME_MULTILINK: cell with two links, one matching -> suppressed
  assert.equal(
    suppressed(
      ["PR #42"],
      "[PR 10](https://github.com/o/r/pull/10), [PR 42](https://github.com/o/r/pull/42)",
    ),
    true,
  );
  assert.equal(
    suppressed(
      ["https://github.com/o/r/pull/42"],
      "https://github.com/o/r/pull/10, https://github.com/o/r/pull/42",
    ),
    true,
  );

  // RESUME_PREFIX: #4 must not suppress /pull/42
  assert.equal(suppressed(["#4"], "https://github.com/o/r/pull/42"), false);
  assert.equal(suppressed(["PR #4"], "https://github.com/o/r/pull/42"), false);
  assert.equal(suppressed(["o/r#4"], "https://github.com/o/r/pull/42"), false);

  // RESUME_QUALIFIED_REF: shorthand o/r#42 matches URL on github.com and shorthand, not other repo/host
  assert.equal(suppressed(["o/r#42"], "https://github.com/o/r/pull/42"), true);
  assert.equal(suppressed(["o/r#42"], "https://github.com/o/r/issues/42"), true);
  assert.equal(suppressed(["o/r#42"], "https://github.com/o/r/pull/42?diff=1#top"), true);
  assert.equal(suppressed(["o/r#42"], "https://github.com/other/r/pull/42"), false);
  assert.equal(suppressed(["o/r#42"], "https://gitlab.com/o/r/pull/42"), false);

  // Canonical URL: host + owner/repo + kind + number
  assert.equal(
    suppressed(
      ["https://github.com/o/r/pull/42/"],
      "https://github.com/o/r/pull/42?tab=files#diff",
    ),
    true,
  );
  assert.equal(
    suppressed(["https://github.com/o/r.git/pull/42"], "https://github.com/o/r/pull/42"),
    true,
  );
  assert.equal(
    suppressed(["https://github.com/o/r/issues/42"], "https://github.com/o/r/pull/42"),
    false,
  );
  assert.equal(
    suppressed(["https://gitlab.com/o/r/pull/42"], "https://github.com/o/r/pull/42"),
    false,
  );
});
