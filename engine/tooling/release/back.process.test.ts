import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { back, Failure, plan, type Options } from "./publish.ts";
import { LOG } from "./scratch-repo.process.test.ts";
import { GITHUB, ready, release, short, world, type World } from "./world.process.test.ts";

const BACK = { backTo: "v1.0.0", reason: "1.1.0 breaks the launcher" };

async function released(t: TestContext): Promise<World & { R1: string }> {
  const w = world(t);
  await release(w.run(w.C1));
  return { ...w, R1: w.tip("refs/heads/stable") };
}

const rollback = (w: World, extra: Partial<Options> = {}) => w.run(w.C2, { ...BACK, ...extra });

void test("a rollback takes the tree and pins of the older release and never finishes a half release", async (t) => {
  const w = await released(t);
  const halt = (step: string) => {
    if (step === "engine-release") throw new Error("stopped");
  };
  await assert.rejects(release(w.run(w.C2, { after: halt })), /stopped/u);
  assert.equal(await back(rollback(w).options), `released v1.1.2 contains ${short(w.P)}`);
  const commit = w.tip("refs/heads/stable");
  assert.equal(w.tip(`${commit}^1`), w.R1);
  assert.deepEqual(w.git("diff", "--name-only", w.S0, commit, "--", ".", ":!.github").split("\n"), [
    ".claude-plugin/plugin.json",
    "skills/agent-orchestration/SKILL.md",
    LOG,
  ]);
  assert.match(
    w.show(commit, LOG),
    /\n## 1\.1\.2\n\n- Returns to the content of v1\.0\.0: 1\.1\.0 breaks the launcher\n/u,
  );
  assert.deepEqual(w.published(), ["1.1.2", "1.1.0"]);
  assert.deepEqual(
    [existsSync(join(w.gh, "v1.1.1")), w.tip("refs/tags/engine-v1.1.2")],
    [false, ""],
  );
});

void test("after a rollback the next release needs --fixed, a later commit of main in its cut", async (t) => {
  const w = await released(t);
  await back(rollback(w).options);
  const action = "gh workflow run release.yml --ref main -f publish=true -f fixed=<sha>";
  const refused = (error: unknown) =>
    error instanceof Failure && error.step === "plan" && error.action === action;
  await assert.rejects(plan(w.run(w.C2).options), refused);
  const cases: [string, string][] = [
    ["the rolled-back cut", w.C1],
    ["an older commit", w.P],
    ["a later commit outside this cut", w.next(w.C1, {})],
  ];
  for (const [label, fixed] of cases)
    await assert.rejects(plan(w.run(w.C2, { fixed }).options), refused, label);
  assert.equal(
    await release(w.run(w.C2, { fixed: w.C2 })),
    `released v1.2.0 contains ${short(w.C2)}`,
  );
});

void test("a rollback that loses stable to another release plans again on the new tip", async (t) => {
  const w = await released(t);
  const other = w.run(w.C2);
  let winner = "";
  const after = async (step: string) => {
    if (step === "tag" && winner === "") winner = await release(other).catch(String);
  };
  const outcome = await back(rollback(w, { after }).options).catch(String);
  assert.equal(winner, `released v1.1.2 contains ${short(w.C2)}`);
  assert.equal(outcome, `released v1.1.3 contains ${short(w.P)}`);
  assert.deepEqual(w.published(), ["1.1.3", "1.1.2", "1.1.0"]);
});

void test("a rollback whose number another run tags first plans again", async (t) => {
  const w = await released(t);
  const run = rollback(w);
  const say = run.options.say;
  run.options.say = (line) => {
    if (line.startsWith("release commit: ") && w.tip("refs/tags/v1.1.1") === "")
      w.git("tag", "v1.1.1", w.C2);
    say?.(line);
  };
  const outcome = await back(run.options).catch(String);
  assert.equal(w.tip("refs/tags/v1.1.1"), w.C2);
  assert.equal(outcome, `released v1.1.2 contains ${short(w.P)}`);
});

void test("a rollback dry run changes no ref and no release", async (t) => {
  const w = await released(t);
  const before = [w.refs(), w.releases()];
  const dry = rollback(w, { publish: false });
  assert.equal(await back(dry.options), `dry run: released v1.1.1 contains ${short(w.P)}`);
  assert.deepEqual([w.refs(), w.releases()], before);
  const commit = dry.lines.find((line) => line.startsWith("release commit: "))?.slice(16) ?? "";
  assert.deepEqual(
    dry.lines.filter((line) => line.startsWith("would ")),
    [
      `would push ${commit}:refs/tags/v1.1.1`,
      "would publish release v1.1.1",
      `would push ${commit}:refs/heads/stable`,
      "would mark release v1.1.1 latest",
      "would dispatch npm-publish.yml for v1.1.1: a stub until it takes a release (#842)",
    ],
  );
});

void test("a rollback that fails after moving stable plans no other rollback and names the command left", async (t) => {
  const w = await released(t);
  writeFileSync(join(w.gh, "..", "latest-fails"), "");
  const error: unknown = await back(rollback(w).options).catch((caught: unknown) => caught);
  assert.deepEqual(w.published(), ["1.1.1", "1.1.0"]);
  const action = `gh release edit v1.1.1 --latest --repo ${GITHUB}`;
  assert.ok(
    error instanceof Failure && error.step === "latest" && error.action === action,
    String(error),
  );
});

const GUARD = "gh workflow run release.yml --ref main -f publish=true -f fixed=<sha>";
const guarded = (error: unknown) =>
  error instanceof Failure && error.step === "plan" && error.action === GUARD;

void test("the same rollback asked twice keeps the --fixed guard", async (t) => {
  const w = await released(t);
  await back(rollback(w).options);
  await back(rollback(w).options);
  await assert.rejects(plan(w.run(w.C2).options), guarded);
});

void test("two rollbacks at once keep the --fixed guard", async (t) => {
  for (const reason of [BACK.reason, "another agent saw it too"])
    await t.test(
      `the other one gives ${reason === BACK.reason ? "the same" : "another"} reason`,
      async (st) => {
        const w = await released(st);
        let other: Promise<unknown> | undefined;
        const after = async (step: string) => {
          if (step === "tag" && other === undefined)
            await (other = back(rollback(w, { reason }).options));
        };
        await back(rollback(w, { after }).options);
        await assert.rejects(plan(w.run(w.C2).options), guarded);
      },
    );
});

void test("a deeper rollback to an older release keeps the newest rolled-back cut", async (t) => {
  const w = await released(t);
  await release(w.run(w.C2));
  await back(rollback(w, { backTo: "v1.1.0" }).options);
  await back(rollback(w).options);
  await assert.rejects(plan(w.run(w.next(w.C2, {}), { fixed: w.C2 }).options), guarded);
});

void test("a rollback that sees stable move before its first push plans again and leaves no stray tag", async (t) => {
  const w = await released(t);
  const other = w.run(w.C2);
  await ready(other);
  const { commit } = JSON.parse(
    readFileSync(join(other.options.state, "release.json"), "utf8"),
  ) as {
    commit: string;
  };
  const run = rollback(w);
  const say = run.options.say;
  let moved = false;
  run.options.say = (line) => {
    if (line.startsWith("release commit: ") && !moved) {
      moved = true;
      execFileSync("git", [
        "-C",
        other.options.repo,
        "push",
        "-q",
        "origin",
        `${commit}:refs/heads/stable`,
      ]);
    }
    say?.(line);
  };
  await back(run.options);
  assert.deepEqual([w.tip("refs/tags/v1.1.1"), existsSync(join(w.gh, "v1.1.1"))], ["", false]);
});

void test("a rollback refuses a release that never reached stable", async (t) => {
  const w = await released(t);
  const halt = (step: string) => {
    if (step === "release") throw new Error("stopped");
  };
  await release(w.run(w.C2, { after: halt })).catch(String);
  const refused = (error: unknown) =>
    error instanceof Failure &&
    error.step === "plan" &&
    /never reached stable/u.test(error.message);
  await assert.rejects(back(rollback(w, { backTo: "v1.1.1" }).options), refused);
});

void test("a rollback forward on top of a deeper rollback keeps the --fixed guard", async (t) => {
  const w = await released(t);
  await release(w.run(w.C2));
  await back(rollback(w).options);
  await back(rollback(w, { backTo: "v1.1.0" }).options);
  await assert.rejects(plan(w.run(w.C2).options), guarded);
});

void test("two rollbacks at once to different releases keep the newest bad cut, whichever wins", async (t) => {
  for (const [first, second] of [
    ["v1.0.0", "v1.1.0"],
    ["v1.1.0", "v1.0.0"],
  ] as const)
    await t.test(`${first} wins over ${second}`, async (st) => {
      const w = await released(st);
      await release(w.run(w.C2));
      let other: Promise<unknown> | undefined;
      const after = async (step: string) => {
        if (step === "tag" && other === undefined)
          await (other = back(rollback(w, { backTo: first }).options));
      };
      await back(rollback(w, { backTo: second, after }).options);
      await assert.rejects(plan(w.run(w.next(w.C2, {}), { fixed: w.C2 }).options), guarded);
    });
});

void test("a rollback to the release already on stable does not turn the guard on", async (t) => {
  const w = await released(t);
  await back(rollback(w, { backTo: "v1.1.0" }).options);
  await assert.doesNotReject(plan(w.run(w.C2).options));
});
