import assert from "node:assert/strict";
import { test } from "node:test";

import { parseYaml } from "../../core/yaml.ts";
import { followupPorts, planFollowups } from "./followups.ts";
import { yamlToPlain } from "./review-exceptions.ts";

void test("a reset on the configured cutoff blocks landing and tracks its exact timestamp", () => {
  const ref = "task-1";
  const assets = parseYaml(`preferences: {land_hold_hours: 2}
followups:
  - {kind: resume, ref: task-1, needs: "!alpha/T2"}
providers:
  - {id: pool-a, family: beta, status: exhausted, exhausted_until: "2026-12-26T08:00:00-05:00"}
`);
  const catalog = parseYaml("models:\n  - {id: model-x, family: beta, scores: {high: 90}}\n");
  assert.ok(assets instanceof Map);
  assert.ok(catalog instanceof Map);
  const a = { ref, risk: "high" };
  const plan = planFollowups({
    a,
    assets,
    catalog: () => catalog,
    item: null,
    linked: [],
    policy: { repo: "demo", aliases: new Map() },
    now: { ms: Date.parse("2026-12-26T11:00:00Z"), offsetMinutes: 0 },
  });
  assert.equal(plan.reason, "review-followup-reset");
  assert.equal(plan.blockers[0]?.reset, "2026-12-26T08:00:00-05:00");
  assert.equal(plan.action?.includes("08:02:00-05:00"), true);
  const seen: unknown[] = [];
  const recorder = {
    hold: (
      _reason: string,
      _action?: unknown,
      _record?: boolean,
      _emit?: unknown,
      _detail?: string,
      blockers?: unknown,
    ) => {
      seen.push(blockers);
      return 3;
    },
  };
  const ports = followupPorts(plan, { ...recorder }, {}, () => undefined);
  assert.ok(ports.followupInputs && ports.followupDecision);
  ports.followupDecision({ ...ports.followupInputs(catalog), approve: () => assert.fail() });
  assert.deepEqual(seen, [plan.blockers.map((b) => b.entry)]);
});

void test("GitLab merge request spellings need association, while issues are unrelated", () => {
  const target = "gitlab.com/Org/Demo#7";
  const cases = [
    ["https://gitlab.com/Org/Demo/-/merge_requests/7", true],
    ["https:-gitlab.com-Org-Demo-merge_requests-7-overview", true],
    ["https://gitlab.com/Org/Demo/issues/7", false],
    ["https:-gitlab.com-Org-Demo-issues-7-overview", false],
  ] as const;
  for (const [ref, defer] of cases) {
    const assets = parseYaml(
      `followups:\n  - {kind: preferred-review, ref: "${ref}", needs: "!alpha/T2"}\n`,
    );
    assert.ok(assets instanceof Map);
    const plan = () =>
      planFollowups({
        a: { ref: target, risk: "high" },
        assets,
        catalog: () => new Map(),
        item: null,
        linked: [],
        policy: { repo: "demo", aliases: new Map() },
        now: { ms: 0, offsetMinutes: 0 },
      });
    if (defer) assert.equal(plan().reason, "followup-association", ref);
    else assert.deepEqual(plan().followups, [], ref);
  }
});

for (const [repo, linkedRepo, label, defer] of [
  ["github.com/org/demo", "github.com/org/demo", "https://github.com/org/demo/ISSUES/9", true],
  ["gitlab.com/Org/Demo", "gitlab.com/Org/Demo", "https://gitlab.com/Org/Demo/ISSUES/9", true],
  ["github.com/org/demo", "github.com/Org/Demo", "github.com/org/demo#9", false],
  ["github.com/org/demo", "github.com/Org/Demo", "https:-github.com-org-demo-issues-9", false],
] as const) {
  void test(`one-call linked followup scope respects forge casing for ${label}`, () => {
    const assets = parseYaml(
      `followups:\n  - {kind: preferred-review, ref: "${label}", needs: "!alpha/T2"}\n`,
    );
    assert.ok(assets instanceof Map);
    const plan = () =>
      planFollowups({
        a: { ref: `${repo}#7`, risk: "high", operation: "merge" },
        assets,
        catalog: () => new Map(),
        item: null,
        linked: [`${linkedRepo}#9`],
        policy: { repo: "demo", aliases: new Map() },
        now: { ms: 0, offsetMinutes: 0 },
      });
    if (defer) assert.equal(plan().reason, "followup-association");
    else assert.equal(plan().followups[0]?.[1], label);
  });
}

void test("landing YAML preserves nested followup and review mappings", () => {
  const data = parseYaml(
    "followups: [{kind: preferred-review}]\nreview: {authorized_exceptions: [{ref: task}]}",
  );
  assert.deepEqual(yamlToPlain(data), {
    followups: [{ kind: "preferred-review" }],
    review: { authorized_exceptions: [{ ref: "task" }] },
  });
});

void test("non-forge current-task holds with clear/rekey/done hints and multiple entries", () => {
  const assets = parseYaml(`followups:
  - {kind: preferred-review, ref: current-task, needs: "!alpha/T2", thread: t1}
  - {kind: preferred-review, ref: current-task, needs: "!beta/T2", thread: t2}
`);
  assert.ok(assets instanceof Map);
  const plan = planFollowups({
    a: { ref: "task-1", risk: "high" },
    assets,
    catalog: () => new Map(),
    item: null,
    linked: [],
    policy: { repo: "demo", aliases: new Map() },
    now: { ms: 0, offsetMinutes: 0 },
  });
  assert.equal(plan.reason, "followup-association");
  assert.equal(plan.blockers.length, 2);
  assert.equal(plan.lines.length, 2);
  assert.ok(plan.lines[0]?.includes("--rekey current-task --ref ITEM") === true);
  assert.ok(
    plan.action?.includes("associate pending review 'current-task'; choose one entry") === true,
  );
});

void test("followup-association matches holdRef strictly without scalarText coercion", () => {
  const assets = parseYaml(`followups:
  - {kind: preferred-review, ref: "1", needs: "!alpha/T2"}
  - {kind: other, ref: 1, needs: "!beta/T2"}
`);
  assert.ok(assets instanceof Map);
  const plan = planFollowups({
    a: { ref: "github.com/org/repo#1", risk: "high" },
    assets,
    catalog: () => new Map(),
    item: null,
    linked: [],
    policy: { repo: "demo", aliases: new Map() },
    now: { ms: 0, offsetMinutes: 0 },
  });
  assert.equal(plan.reason, "followup-association");
  assert.ok(plan.hold);
  assert.equal(plan.hold.holdRef, "1");
  assert.equal(plan.hold.entries.length, 1);
  assert.equal(plan.hold.entries[0]?.get("ref"), "1");
});
