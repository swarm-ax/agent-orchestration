import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { appendFileSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { TARGETS } from "../release-manifest.ts";
import { Failure, publish } from "./publish.ts";
import { fragment, SKILL, skillHead } from "./scratch-repo.fixture.ts";
import { fakeEngine, GITHUB, ready, release, short, world, type Run } from "./world.fixture.ts";

const SCRIPT = new URL("./publish.ts", import.meta.url).pathname;

const failed =
  (step: string, message = /./u) =>
  (error: unknown) =>
    error instanceof Failure && error.step === step && message.test(error.message);

void test("a dry run prints each step it would take and changes no ref and no release", async (t) => {
  const w = world(t);
  const before = [w.refs(), w.releases()];
  const dry = w.run(w.C1, { publish: false });
  const output = join(dry.options.state, "..", "github-output");
  dry.options.output = output;
  const line = await release(dry);
  const commit = dry.lines.find((text) => text.startsWith("release commit: "))?.slice(16) ?? "";
  assert.deepEqual([w.refs(), w.releases()], before);
  assert.ok(
    dry.lines.includes(
      "insufficient sample: native coverage unavailable: could not find two skill release tags",
    ),
  );
  assert.deepEqual(
    dry.lines.filter((text) => text.startsWith("would ")),
    [
      `would push ${commit}:refs/tags/engine-v1.1.0`,
      "would publish release engine-v1.1.0 with 7 assets",
      `would push ${commit}:refs/tags/v1.1.0`,
      "would publish release v1.1.0",
      `would push ${commit}:refs/heads/stable`,
      "would mark release v1.1.0 latest",
      "would dispatch npm-publish.yml for v1.1.0: a stub until it takes a release (#842)",
    ],
  );
  assert.equal(line, `dry run: released v1.1.0 contains ${short(w.C1)}`);
  assert.equal(
    readFileSync(output, "utf8"),
    `assets=${join(dry.options.state, "engine-v1.1.0")}\n`,
  );
  // Differential: the real run of the same request takes exactly the printed steps, on the same commit.
  const real = w.run(w.C1);
  await release(real);
  const steps = (lines: string[]) =>
    lines
      .filter((text) => /^(?:would )?(?:push|publish|mark|dispatch) /u.test(text))
      .map((text) => text.replace(/^would /u, ""));
  assert.deepEqual(steps(real.lines), steps(dry.lines));
});

void test("a release pushes the tags, publishes both releases and moves stable last", async (t) => {
  const w = world(t);
  const steps: string[] = [];
  const run = w.run(w.C1, { after: (step) => void steps.push(step) });
  assert.equal(await release(run), `released v1.1.0 contains ${short(w.C1)}`);
  assert.deepEqual(steps, [
    "engine-tag",
    "engine-release",
    "tag",
    "release",
    "stable",
    "latest",
    "npm",
  ]);
  const commit = w.tip("refs/heads/stable");
  assert.deepEqual(w.git("show", "-s", "--format=%P", commit).split(" "), [w.S0, w.C1]);
  assert.deepEqual([w.tip("refs/tags/engine-v1.1.0"), w.tip("refs/tags/v1.1.0")], [commit, commit]);
  const tree = w.git("rev-parse", `${w.C1}^{tree}`);
  assert.deepEqual(w.release("engine-v1.1.0"), {
    latest: "--latest=false",
    notes: `Native engine binaries of source_tree ${tree}. Verify one with: gh attestation verify <file> --repo ${GITHUB}`,
    assets: [
      ...TARGETS.map((target) => `agent-orchestration-${target}`),
      "engine.txt",
      "manifest.json",
    ].sort(),
  });
  assert.deepEqual(w.release("v1.1.0"), {
    latest: "--latest=false",
    notes: "- Add a feature.",
    assets: [],
  });
  assert.equal(w.latest(), "v1.1.0");
  assert.equal(await release(w.run(w.C1)), "included in v1.1.0");
});

void test("stopping after any step and asking again ends with one complete release", async (t) => {
  const cases: [string, string[], string[]][] = [
    ["engine-tag", ["1.1.1"], ["1.1.1"]],
    ["engine-release", ["1.1.0"], ["1.1.1", "1.1.0"]],
    ["tag", ["1.1.0"], ["1.1.1", "1.1.0"]],
    ["release", ["1.1.0"], ["1.1.1", "1.1.0"]],
    ["stable", ["1.1.0"], ["1.1.1", "1.1.0"]],
    ["latest", ["1.1.0"], ["1.1.1", "1.1.0"]],
  ];
  for (const [stop, same, newer] of cases)
    for (const [label, expected] of [
      ["the same", same],
      ["a newer", newer],
    ] as const)
      await t.test(`stop after ${stop}, then ${label} commit`, async (st) => {
        const w = world(st);
        const halt = (step: string) => {
          if (step === stop) throw new Error(`stopped after ${step}`);
        };
        await assert.rejects(release(w.run(w.C1, { after: halt })), /stopped after/u);
        assert.equal(w.tip("refs/heads/stable") === w.S0, !["stable", "latest"].includes(stop));
        const cut = label === "the same" ? w.C1 : w.C2;
        const again = w.run(cut);
        const final =
          cut === w.C2 || stop === "engine-tag"
            ? `released v1.1.1 contains ${short(cut)}`
            : "included in v1.1.0";
        assert.equal(await release(again), final);
        assert.deepEqual(w.published(), expected);
        assert.equal(w.latest(), `v${expected[0]}`);
        const finished = again.lines.filter((line) => line.startsWith("finish first: "));
        assert.equal(finished.length, ["engine-release", "tag", "release"].includes(stop) ? 1 : 0);
      });
});

void test("of two runs at once one wins and the other is refused at the fast-forward push", async (t) => {
  const w = world(t);
  const [first, second] = [w.run(w.C1), w.run(w.C2)];
  let winner = "";
  first.options.after = async (step) => {
    if (step === "engine-tag") winner = await release(second).catch(String);
  };
  const loser: unknown = await release(first).catch((error: unknown) => error);
  assert.equal(winner, `released v1.1.1 contains ${short(w.C2)}`);
  assert.ok(failed("stable")(loser), String(loser));
  assert.deepEqual(w.published(), ["1.1.1"]);
  assert.equal(w.latest(), "v1.1.1");
  assert.equal(await release(w.run(w.C1)), "included in v1.1.1");
});

void test("a plan made before stable moved is refused before it pushes anything", async (t) => {
  const w = world(t);
  const stale = w.run(w.C1);
  await ready(stale);
  await release(
    w.run(w.next(w.S0, { "changes/feature.md": fragment("patch", "- Fix it first.") })),
  );
  const refs = w.refs();
  await assert.rejects(publish(stale.options), failed("base", /stable moved/u));
  assert.equal(w.refs(), refs);
});

void test("the exact release commit is checked before anything is published", async (t) => {
  const w = world(t);
  const nameless = w.next(w.C2, {
    [SKILL]: skillHead("1.0.0").replace("name: agent-orchestration\n", ""),
  });
  const tree = w.git("rev-parse", `${w.C1}^{tree}`);
  const report = (version: string) =>
    `{"schema":1,"engine_version":"${version}","source_tree":"${tree}"}`;
  const cases: [string, Run, RegExp][] = [
    ["an invalid skill", w.run(nameless), /invalid skill/u],
    [
      "a report of another version",
      w.run(w.C1, {
        build: (version, _, out) => void fakeEngine(version, tree, out, report("9.9.9")),
      }),
      /reported .*9\.9\.9/u,
    ],
    [
      "a binary that is not the pinned one",
      w.run(w.C1, {
        build: (version, sourceTree, out) => {
          fakeEngine(version, sourceTree, out);
          for (const target of TARGETS)
            appendFileSync(join(out, `agent-orchestration-${target}`), "#\n");
        },
      }),
      /SHA-256 mismatch/u,
    ],
    [
      "a report that the environment changes",
      w.run(w.C1, {
        build: (version, _, out) =>
          void fakeEngine(version, tree, out, report(`\${AO_BUILD_ENGINE_VERSION:-${version}}`)),
      }),
      /reported/u,
    ],
  ];
  const before = [w.refs(), w.releases()];
  for (const [label, run, message] of cases)
    await assert.rejects(ready(run), failed("check", message), label);
  assert.deepEqual([w.refs(), w.releases()], before);
});

void test("the command prints one final line and exits 0 or 1", (t) => {
  const w = world(t);
  const cli = (run: Run, ...args: string[]) => {
    const env = {
      ...process.env,
      GITHUB_REPOSITORY: GITHUB,
      GITHUB_OUTPUT: join(run.options.repo, "..", "out"),
    };
    let last = spawnSync("true", { encoding: "utf8" });
    for (const command of ["plan", "prepare", "publish"]) {
      const argv = [SCRIPT, command, ...args, "--state", run.options.state];
      last = spawnSync(process.execPath, argv, { cwd: run.options.repo, env, encoding: "utf8" });
      if (last.status !== 0) break;
    }
    return [last.status, String(last.stdout).trim().split("\n").at(-1)];
  };
  assert.deepEqual(cli(w.run(w.P)), [0, "dry run: included in v1.0.0"]);
  w.git("update-ref", "-d", "refs/heads/stable");
  assert.deepEqual(cli(w.run(w.C1), "--publish"), [
    1,
    "failed at plan: the remote has no stable branch yet; the release bot creates it when it takes over (#842); action: gh workflow run release.yml --ref main -f publish=false",
  ]);
});

void test("an engine release left as a draft is never finished: its number is burnt", async (t) => {
  const w = world(t);
  const dies = join(w.gh, "..", "upload-dies");
  writeFileSync(dies, "");
  await assert.rejects(release(w.run(w.C1)), failed("engine-release", /upload interrupted/u));
  rmSync(dies);
  assert.equal(await release(w.run(w.C1)), `released v1.1.1 contains ${short(w.C1)}`);
});
