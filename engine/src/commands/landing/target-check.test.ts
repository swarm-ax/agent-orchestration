// Literal cases for the High risk paths (L4.1-L4.4c) and the stale-target check (L10.0-L10.9); the
// differential corpus is in `target-check.process.test.ts`.
import assert from "node:assert/strict";
import { test } from "node:test";

import type { YamlMap } from "../../core/yaml.ts";
import {
  checkLandingTarget,
  landingHighRisk,
  LandingError,
  planCommand,
  rebaseStaleAction,
  updateStaleBaseCommand,
} from "./entry.ts";
import type {
  Json,
  JsonObject,
  LandArgs,
  LandingStop,
  Reminder,
  TargetCheckInput,
} from "./entry.ts";
import { fakeGit, sha } from "./target-fake.test.ts";
import type { GitAnswers } from "./target-fake.test.ts";

const [B, H, T] = [sha("b"), sha("a"), sha("c")];
const ARGS: LandArgs = { risk: "low", ref: "PR-1", repo: "/repo", base: B, head: H };
const RESOLVED: GitAnswers = {
  [`rev-parse ${B}^{commit}`]: [0, `${B}\n`],
  [`rev-parse ${H}^{commit}`]: [0, `${H}\n`],
  "rev-parse HEAD^{commit}": [0, `${H}\n`],
};
const changed = (...paths: string[]): GitAnswers => ({
  ...RESOLVED,
  diff: [0, paths.map((path) => `:100644 100644 ${sha("1")} ${sha("2")} M\0${path}\0`).join("")],
});
const SRC = { "High risk": [{ kind: "glob", value: "src/**" }] };
const AUTO = { kind: "class", value: "auto-activating" };

function highRisk(a: LandArgs, policy: JsonObject, git: GitAnswers = changed("src/a.ts")) {
  const calls: unknown[] = [];
  const result = landingHighRisk(a, fakeGit(git, calls), policy);
  return { result, calls };
}
const fails = (a: LandArgs, policy: JsonObject, git: GitAnswers, message: string | RegExp) =>
  assert.throws(
    () => highRisk(a, policy, git),
    (error) => {
      assert.ok(error instanceof LandingError);
      if (typeof message === "string") assert.equal(error.message, message);
      else assert.match(error.message, message);
      return true;
    },
  );
const RANGE = "pass the current --base and --head to classify changed paths";

void test("L4.1-L4.2: high risk or no rule decides without git", () => {
  assert.deepEqual(highRisk({ ...ARGS, risk: "high" }, SRC), { result: true, calls: [] });
  assert.deepEqual(highRisk(ARGS, {}), { result: false, calls: [] });
  const other = { "High risk": [{ kind: "class", value: "migrations" }] };
  assert.deepEqual(highRisk(ARGS, other), { result: false, calls: [] });
});

void test("L4.3: base and head must name commits in the checkout", () => {
  fails({ ...ARGS, base: null }, SRC, RESOLVED, RANGE);
  fails({ ...ARGS, base: "abc" }, SRC, RESOLVED, RANGE);
  fails(ARGS, SRC, { ...RESOLVED, [`rev-parse ${B}^{commit}`]: [0, `${sha("e")}\n`] }, RANGE);
  fails(ARGS, SRC, { ...RESOLVED, [`rev-parse ${H}^{commit}`]: [128, "fatal\n"] }, RANGE);
  const upper = highRisk({ ...ARGS, base: B.toUpperCase(), head: "" }, SRC);
  assert.equal(upper.result, true);
  assert.deepEqual(upper.calls.slice(0, 2), [
    ["git", "rev-parse", "--verify", "--end-of-options", `${B}^{commit}`],
    ["git", "rev-parse", "--verify", "--end-of-options", "HEAD^{commit}"],
  ]);
});

void test("L4.4: an unreadable or undecodable diff holds with its recovery", () => {
  fails(
    { ...ARGS, receipt: "r.json" },
    SRC,
    { ...RESOLVED, diff: "<undecodable>" },
    "a changed path is not valid UTF-8, so High risk rules cannot classify the diff; land it as " +
      "high risk: run orch.py land-check --risk high --ref PR-1 --repo /repo " +
      `--base ${B} --head ${H} --receipt r.json`,
  );
  const restore = "restore access to the committed diff and rerun the command";
  fails(ARGS, SRC, { ...RESOLVED, diff: [128, "fatal\n"] }, restore);
  fails(ARGS, SRC, { ...RESOLVED, diff: [0, "x\0"] }, restore);
});

void test("L4.4c: changed paths go through the review matcher", () => {
  assert.equal(highRisk(ARGS, SRC, changed("lib/a.ts")).result, false);
  const source = { "High risk": [{ kind: "source", value: "./a/b.txt" }] };
  assert.equal(highRisk(ARGS, source, changed("a/b.txt")).result, true);
  const auto = (options?: Json) => ({
    "High risk": [{ kind: "class", value: "auto-activating" }],
    ...(options === undefined ? {} : { "Review-options": options }),
  });
  assert.equal(highRisk(ARGS, auto(), changed(".github/workflows/ci.yml")).result, true);
  const excluded = auto({ auto_activating_exclude: [".github/**"] });
  assert.equal(highRisk(ARGS, excluded, changed(".github/workflows/ci.yml")).result, false);
  assert.equal(highRisk(ARGS, auto(null), changed(".github/workflows/ci.yml")).result, true);
});

void test("L4: policy shapes the parser never writes fail closed", () => {
  const rejects = (policy: JsonObject) => assert.throws(() => highRisk(ARGS, policy), LandingError);
  rejects({ "High risk": "src/**" });
  rejects({ "High risk": [{ kind: "regex", value: "x" }] });
  rejects({ "High risk": [{ kind: "glob", value: "x", note: 1 }] });
  rejects({ "High risk": [{ kind: "glob" }] });
  rejects({ "High risk": [{ kind: "glob", value: 5 }] });
  rejects({ "High risk": [AUTO], "Review-options": "x" });
  rejects({ "High risk": [AUTO], "Review-options": { auto_activating_exclude: "x" } });
  rejects({ "High risk": [AUTO], "Review-options": { auto_activating_exclude: null } });
  const named = { "High risk": [{ kind: "glob", value: "auto-activating" }] };
  const unused = { ...named, "Review-options": { auto_activating_exclude: "x" } };
  assert.equal(highRisk(ARGS, unused, changed("auto-activating")).result, true);
  const ignored = { ...SRC, "Review-options": { auto_activating_exclude: "x" } };
  assert.equal(highRisk(ARGS, ignored).result, true);
  assert.equal(highRisk(ARGS, { "Review-options": "x" }).result, false);
  assert.equal(highRisk(ARGS, { ...SRC, "Review-options": "x" }).result, true);
});

const ANCESTRY = `merge-base --is-ancestor ${T} ${H}`;
const GIT: GitAnswers = { [ANCESTRY]: [1, ""], "remote get-url -- origin": [0, "url\n"] };

function check(input: Partial<TargetCheckInput> & { answers?: GitAnswers } = {}) {
  const calls: unknown[] = [];
  const reminders: Reminder[] = [];
  const merged: unknown[] = [];
  const { answers, ...rest } = input;
  const stop: LandingStop | undefined = checkLandingTarget({
    a: ARGS,
    replay: ARGS,
    repoDir: "/repo",
    tip: T,
    localRemote: "origin",
    head: H,
    queue: false,
    targetPolicy: {},
    ref: "PR-1",
    assets: new Map(),
    git: fakeGit(answers ?? GIT, calls),
    clock: () => 1000,
    mergedResult: {
      run: (args) => {
        merged.push(args);
        return true;
      },
    },
    defer: (reminder) => reminders.push(reminder),
    ...rest,
  });
  const produced = reminders.map((reminder) => [reminder.prefix, reminder.produce()]);
  return { stop, calls, produced, merged };
}
const STALE = "hold landing; target moved since the branch base; ";
const EXPIRED = { rc: 3, action: "hold landing; wait-checks budget expired" };
const update = updateStaleBaseCommand(ARGS, "/repo", "PR-1", T, H);

void test("L10.0: the fetch reminder runs once the gate decides", () => {
  const { stop, calls, produced } = check({ tip: H });
  assert.equal(stop, undefined);
  const fetch = "run git fetch origin immediately before land-check to verify the current target";
  assert.deepEqual(produced, [["advisory: ", fetch]]);
  assert.deepEqual(calls, [["git", "remote", "get-url", "--", "origin"]]);
  assert.deepEqual(check({ tip: H, localRemote: "" }).produced, [["advisory: ", null]]);
  const missing = { ...GIT, "remote get-url -- origin": [2, "error\n"] } as const;
  assert.deepEqual(check({ tip: H, answers: missing }).produced, [["advisory: ", null]]);
  const spaced = check({
    tip: H,
    localRemote: "up stream",
    answers: { "remote get-url -- up stream": [0, ""] },
  });
  assert.ok(String(spaced.produced[0]?.[1]).startsWith("run git fetch 'up stream' immediately"));
});

void test("L10.1-L10.2a: the deadline and the ancestry decide staleness", () => {
  const late = check({ a: { ...ARGS, _wait_checks_deadline: 1000 } });
  const fetchOnly = [["git", "remote", "get-url", "--", "origin"]];
  assert.deepEqual([late.stop?.rc, late.stop?.action, late.calls], [3, EXPIRED.action, fetchOnly]);
  const timedOut = { [ANCESTRY]: [124, "git timed out"] } as const;
  const waiting = check({ a: { ...ARGS, _wait_checks_deadline: 1010 }, answers: timedOut });
  assert.deepEqual(
    [waiting.stop?.lastReason, waiting.stop?.action],
    ["checks-pending", EXPIRED.action],
  );
  assert.equal(check({ answers: timedOut }).stop?.lastReason, "stale-base");
  assert.equal(check({ answers: { [ANCESTRY]: [0, ""] } }).stop, undefined);
  assert.equal(check({ answers: { [ANCESTRY]: [128, ""] } }).stop?.lastReason, "stale-base");
  assert.equal(
    check({ a: { ...ARGS, _wait_checks_deadline: "soon" } }).stop?.lastReason,
    "checks-pending",
  );
});

void test("L10.3-L10.4: the queue and the merged-result check admit a stale base", () => {
  assert.equal(check({ queue: true }).stop, undefined);
  const policy = { "Merged-result check": ["make", "check"], "Merged-result env": ["CI"] };
  const passed = check({
    queue: true,
    targetPolicy: policy,
    a: { ...ARGS, _wait_checks_deadline: 1010 },
  });
  assert.equal(passed.stop, undefined);
  assert.deepEqual(passed.merged, [
    { root: "/repo", tip: T, head: H, command: ["make", "check"], env: ["CI"], deadline: 1010 },
  ]);
  const failed = check({
    targetPolicy: { "Merged-result check": ["make"] },
    mergedResult: { run: () => false },
  });
  assert.equal(failed.stop?.action, STALE + update);
  const empty = check({ targetPolicy: { "Merged-result check": [] } });
  assert.deepEqual([empty.stop?.action, empty.merged], [STALE + update, []]);
  const env = { "Merged-result check": ["make"], "Merged-result env": null };
  for (const targetPolicy of [
    env,
    { "Merged-result check": "make" },
    { "Merged-result check": ["make", 1] },
  ]) {
    const result = check({ targetPolicy, queue: true });
    assert.equal(result.stop?.rc, 3);
    assert.ok((result.stop.action ?? "").includes("repair Merged-result"));
    assert.deepEqual(result.merged, []);
  }
});

void test("L10.5-L10.7: the cap's recovery comes before the branch update", () => {
  const final = { base: sha("f"), head: sha("d") };
  const rebase = rebaseStaleAction(ARGS, "/repo", final, T);
  assert.equal(
    rebase,
    `run test "$(git -C /repo rev-parse HEAD)" = ${sha("d")} && git -C /repo rebase --onto ${T} ` +
      `${sha("f")} && orch.py land-check --base ${T} --ref PR-1 --risk low --repo /repo ` +
      `--head "$(git -C /repo rev-parse HEAD)"`,
  );
  const capped = check({ capFinal: final, capRecovery: "run cap-step" }).stop;
  assert.deepEqual(
    [capped?.rc, capped?.recorded, capped?.action],
    [3, "stale-base", STALE + rebase],
  );
  assert.equal(check({ capRecovery: "run cap-step" }).stop?.action, STALE + "run cap-step");
  assert.equal(check({ capRecovery: "" }).stop?.action, STALE + update);
  assert.equal(
    update,
    `on the branch at ${H}, run test "$(git -C /repo rev-parse HEAD)" = ${H} && git -C /repo merge ` +
      `--no-edit --no-ff ${T} && git -C /repo push && orch.py land-check --repo /repo --ref PR-1 ` +
      `--risk low --base ${T}`,
  );
});

void test("L10.7: the retry keeps the forge flags and writes the receipt it was given", () => {
  const forge = { ...ARGS, adapter: "github", receipt: "r.json", operation: "merge", now: "x" };
  assert.equal(
    updateStaleBaseCommand(forge, "/my repo", "PR-1", T, H).split(" && ").at(-1),
    "orch.py land-check --repo '/my repo' --ref PR-1 --risk low --write-receipt r.json --adapter github",
  );
  assert.throws(() => updateStaleBaseCommand({ ref: "PR-1" }, "/repo", "PR-1", T, H), LandingError);
  assert.equal(check({ a: { ref: "PR-1" } }).stop?.lastReason, "stale-base");
});

void test("L10.8: the advisory chain plan reminds the plan command of the replay", () => {
  const assets: YamlMap = new Map([
    ["preferences", new Map([["review", new Map([["chain_plan", "advisory"]])]])],
  ]);
  const replay = { ...ARGS, receipt: "r.json", operation: "merge" };
  const { stop, produced } = check({ assets, replay });
  assert.equal(stop?.action, STALE + update);
  assert.deepEqual(produced.at(-1), ["", ["review plan:", `1. ${planCommand(replay)}`]]);
  assert.ok(planCommand(replay).includes("--plan --write-receipt r.json"));
  assert.equal(check({ assets, capRecovery: "run x" }).produced.length, 1);
});
