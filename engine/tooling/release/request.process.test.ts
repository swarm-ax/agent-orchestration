import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";

import { Busy, type Actions, type Run } from "./forge.ts";
import { Failure } from "./publish.ts";
import { request, type Request } from "./request.ts";
import { fragment } from "./scratch-repo.process.test.ts";
import { release, short, world, type World } from "./world.process.test.ts";

type FakeRun = Run & { workflow: string; inputs: Record<string, string> };
type Fake = {
  runs: FakeRun[];
  dispatched: { workflow: string; inputs: Record<string, string> }[];
  logs: Map<number, string>;
  actions: Actions;
  add: (workflow: string, status: string, head: string) => FakeRun;
};
type Asked = { o: Request; sleeps: number[]; lines: string[] };

const PUBLISH = { publish: "true" };
const BACK = { backTo: "v1.0.0", reason: "1.1.0 breaks the launcher" };
const BACK_INPUTS = { back_to: "v1.0.0", reason: "1.1.0 breaks the launcher", publish: "true" };

/** A forge whose runs change only when a test's tick changes them. Ids start at 100. */
function fake(w: World): Fake {
  const runs: FakeRun[] = [];
  const dispatched: Fake["dispatched"] = [];
  const add = (
    workflow: string,
    status: string,
    head: string,
    inputs: Record<string, string> = PUBLISH,
  ) => {
    const run = { id: 100 + runs.length, workflow, inputs, status, conclusion: "", head };
    runs.unshift(run);
    return run;
  };
  const logs = new Map<number, string>();
  const plain = ({ id, status, conclusion, head }: Run): Run => ({ id, status, conclusion, head });
  const actions: Actions = {
    dispatch(workflow, inputs) {
      dispatched.push({ workflow, inputs });
      return add(workflow, "queued", w.tip("refs/heads/main"), inputs).id;
    },
    runs: (workflow) => runs.filter((run) => run.workflow === workflow).map(plain),
    run(id) {
      const run = runs.find((item) => item.id === id);
      if (run === undefined) throw new Error(`no run ${id}`);
      return plain(run);
    },
    logs: (id) => logs.get(id) ?? "",
  };
  return { runs, dispatched, logs, actions, add };
}

/** A request from a clone of the world's remote. Each sleep advances the clock and runs the next tick. */
function asked(w: World, f: Fake, extra: Partial<Request> = {}, ticks: (() => unknown)[] = []) {
  let clock = 0;
  const result: Asked = {
    sleeps: [],
    lines: [],
    o: {
      repo: w.run(w.C2).options.repo,
      remote: "origin",
      publish: true,
      deadline: 40 * 60_000,
      actions: f.actions,
      now: () => clock,
      sleep: async (ms) => {
        clock += ms;
        result.sleeps.push(ms);
        await ticks.shift()?.();
      },
      say: (line) => void result.lines.push(line),
      ...extra,
    },
  };
  return result;
}

/** The fake's runs, newest first. */
function at(f: Fake, index: number): FakeRun {
  const run = f.runs[index];
  if (run === undefined) throw new Error(`no run at ${index}`);
  return run;
}

const end = (run: FakeRun, conclusion: string) =>
  Object.assign(run, { status: "completed", conclusion });

/** The release workflow of `run`'s head, through publish.ts on the world's remote. Returns its final line. */
async function publishOf(w: World, run: FakeRun): Promise<string> {
  if (run.status === "completed") return "";
  const line = await release(w.run(run.head));
  end(run, "success");
  return line;
}

/** A rollback on the world's remote: a release commit with v1.0.0's cut on top of stable. */
function rollbackOf(w: World, run: FakeRun | undefined, version: string): void {
  if (run?.status === "completed") return;
  const stable = w.tip("refs/heads/stable");
  const message = `Release v${version} (cut ${w.P})`;
  const who = ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid"];
  const commit = w.git(
    ...who,
    "commit-tree",
    `${w.S0}^{tree}`,
    "-p",
    stable,
    "-p",
    w.P,
    "-m",
    message,
  );
  w.git("update-ref", `refs/tags/v${version}`, commit);
  w.git("update-ref", "refs/heads/stable", commit);
  if (run !== undefined) end(run, "success");
}

const failed = (step: string, message: string | RegExp, action: string) => (error: unknown) =>
  error instanceof Failure &&
  error.step === step &&
  error.action === action &&
  (typeof message === "string" ? error.message === message : message.test(error.message));

async function released(t: TestContext): Promise<World> {
  const w = world(t);
  await release(w.run(w.C2));
  return w;
}

void test("a request starts one run, waits with backoff until stable has its commit, and asking again is safe", async (t) => {
  const w = world(t);
  const f = fake(w);
  let workflow = "";
  const ticks = [
    () => Object.assign(at(f, 0), { status: "in_progress" }),
    async () => (workflow = await publishOf(w, at(f, 0))),
  ];
  const first = asked(w, f, {}, ticks);
  // Differential: the request ends with the final line of the workflow run it waited for.
  assert.deepEqual(
    [await request(first.o), workflow],
    [workflow, `released v1.1.0 contains ${short(w.C2)}`],
  );
  assert.deepEqual(f.dispatched, [{ workflow: "release.yml", inputs: PUBLISH }]);
  assert.deepEqual(first.sleeps, [10_000, 15_000]);
  assert.equal(await request(asked(w, f).o), "included in v1.1.0");
  w.git("update-ref", "refs/heads/main", w.next(w.C2, {}));
  assert.equal(await request(asked(w, f).o), "nothing to release");
  assert.equal(f.dispatched.length, 1);
});

void test("a run that a newer request replaced is not a failure: the request follows the newer run", async (t) => {
  const w = world(t);
  const f = fake(w);
  const newer = w.next(w.C2, { "changes/more.md": fragment("patch", "- More.") });
  let other: FakeRun | undefined;
  const ticks = [
    () => {
      w.git("update-ref", "refs/heads/main", newer);
      other = f.add("release.yml", "queued", newer);
      end(at(f, 1), "cancelled");
    },
    () => Object.assign(other ?? {}, { status: "in_progress" }),
    () => publishOf(w, other ?? at(f, 0)),
  ];
  const r = asked(w, f, {}, ticks);
  assert.equal(await request(r.o), `released v1.1.0 contains ${short(w.C2)}`);
  assert.deepEqual(
    [f.dispatched.length, r.lines.filter((line) => line.startsWith("following "))],
    [1, ["following run 101, which asks for the same"]],
  );
});

void test("a cancelled run whose commit stable does not have is started again", async (t) => {
  const w = world(t);
  const f = fake(w);
  const ticks = [() => end(at(f, 0), "cancelled"), () => {}, () => publishOf(w, at(f, 0))];
  assert.equal(await request(asked(w, f, {}, ticks).o), `released v1.1.0 contains ${short(w.C2)}`);
  assert.deepEqual(f.dispatched, [
    { workflow: "release.yml", inputs: PUBLISH },
    { workflow: "release.yml", inputs: PUBLISH },
  ]);
});

void test("a cancelled rollback is asked for again until stable has the older release", async (t) => {
  const w = await released(t);
  const f = fake(w);
  const ticks = [
    () => end(at(f, 0), "cancelled"),
    () => {},
    () => rollbackOf(w, f.runs[0], "1.1.1"),
  ];
  assert.equal(await request(asked(w, f, BACK, ticks).o), `released v1.1.1 contains ${short(w.P)}`);
  const back = { workflow: "release-back.yml", inputs: BACK_INPUTS };
  assert.deepEqual(f.dispatched, [back, back]);
  assert.equal(await request(asked(w, f, BACK).o), "included in v1.1.1");
});

void test("a release that stable gained during the wait counts even below a later rollback", async (t) => {
  const w = world(t);
  const f = fake(w);
  const ticks = [
    async () => {
      await publishOf(w, at(f, 0));
      rollbackOf(w, undefined, "1.1.1");
    },
  ];
  assert.equal(await request(asked(w, f, {}, ticks).o), `released v1.1.0 contains ${short(w.C2)}`);
});

void test("no second run starts while a run that asks for the same is in progress", async (t) => {
  const w = world(t);
  const f = fake(w);
  const same = f.add("release.yml", "queued", w.C2);
  f.add("release.yml", "in_progress", w.C1);
  const r = asked(w, f, {}, [() => publishOf(w, same)]);
  const following = () => r.lines.filter((text) => text.startsWith("following "));
  assert.deepEqual(
    [await request(r.o), f.dispatched, following()],
    [`released v1.1.0 contains ${short(w.C2)}`, [], ["following run 100, which asks for the same"]],
  );
});

void test("the deadline ends the wait with failed at wait and the command that asks again", async (t) => {
  const w = world(t);
  const f = fake(w);
  const r = asked(w, f, { deadline: 2 * 60_000 });
  const action = "node engine/tooling/release.ts request --publish";
  await assert.rejects(
    request(r.o),
    failed("wait", "the 2 min deadline passed; run 100 is queued", action),
  );
  assert.deepEqual(r.sleeps, [10_000, 15_000, 22_500, 33_750, 38_750]);
});

void test("--fixed goes to the workflow, and a refusal of the workflow names the request that asks for it", async (t) => {
  const w = await released(t);
  rollbackOf(w, undefined, "1.1.1");
  const f = fake(w);
  const refusal = (action: string) =>
    `\uFEFF2026-12-24T08:00:00.1234567Z plan: release v1.2.0\n` +
    `2026-12-24T08:00:01.1234567Z \u001b[31mfailed at plan: stable went back from the release of ${w.C2}; name a later commit of main in this cut that fixes it; action: ${action}\u001b[0m\n`;
  const fail = (log: string) => () => {
    f.logs.set(at(f, 0).id, log);
    end(at(f, 0), "failure");
  };
  const why = `stable went back from the release of ${w.C2}; name a later commit of main in this cut that fixes it`;
  const workflow = "gh workflow run release.yml --ref main -f publish=true -f fixed=<sha>";
  const r = asked(w, f, {}, [fail(refusal(workflow))]);
  await assert.rejects(
    request(r.o),
    failed("plan", why, "node engine/tooling/release.ts request --publish --fixed <sha>"),
  );
  await assert.rejects(
    request(asked(w, f, { fixed: w.C2 }, [fail("")]).o),
    failed("run", "run 101 ended failure without a final line", "gh run view 101 --log-failed"),
  );
  assert.deepEqual(
    f.dispatched.map((item) => item.inputs),
    [PUBLISH, { publish: "true", fixed: w.C2 }],
  );
  const back =
    "gh workflow run release-back.yml --ref main -f publish=true -f back_to='v1.0.0' -f reason='it'\\''s broken'";
  const asked2 = asked(w, f, { ...BACK, backTo: "v1.1.0" }, [fail(refusal(back))]);
  await assert.rejects(
    request(asked2.o),
    failed(
      "plan",
      why,
      "node engine/tooling/release.ts request --publish --back-to 'v1.0.0' --reason 'it'\\''s broken'",
    ),
  );
});

void test("a busy forge is asked again as it says, and only within bounds", async (t) => {
  const w = world(t);
  const f = fake(w);
  let busy = 2;
  const flaky = (wait?: number): Actions => ({
    ...f.actions,
    run: (id) => {
      if (busy-- > 0) throw new Busy("gh api actions/runs/100: HTTP 429 slow down", wait);
      return f.actions.run(id);
    },
  });
  const limited = asked(w, f, { actions: flaky(30_000) }, [
    () => {},
    () => {},
    () => publishOf(w, at(f, 0)),
  ]);
  assert.equal(await request(limited.o), `released v1.1.0 contains ${short(w.C2)}`);
  assert.deepEqual(limited.sleeps, [30_000, 30_000, 10_000]);
  busy = Infinity;
  const down = asked(w, f, { actions: flaky() });
  const action = "node engine/tooling/release.ts request --publish";
  w.git(
    "update-ref",
    "refs/heads/main",
    w.next(w.C2, { "changes/a.md": fragment("patch", "- A.") }),
  );
  const gaveUp = failed("wait", "gh api actions/runs/100: HTTP 429 slow down", action);
  const after = await request(down.o).catch(gaveUp);
  assert.deepEqual([after, down.sleeps], [true, [10_000, 20_000, 40_000, 80_000]]);
  // A wait the forge asks for that ends past the deadline is not waited for at all.
  const late = asked(w, f, { actions: flaky(3_600_000) });
  const refused = await request(late.o).catch(failed("wait", /HTTP 429/u, action));
  assert.deepEqual([refused, late.sleeps], [true, []]);
});

void test("a dispatch the forge answered with an error but started anyway is followed, not repeated", async (t) => {
  const w = world(t);
  const f = fake(w);
  let listed = false;
  const actions: Actions = {
    ...f.actions,
    dispatch: (workflow, inputs) => {
      f.actions.dispatch(workflow, inputs);
      throw new Busy("gh api actions/workflows/release.yml/dispatches: HTTP 502 Bad Gateway");
    },
    // The run the forge started shows up in the list only after a while.
    runs: (workflow) => (listed ? f.actions.runs(workflow) : []),
  };
  const ticks = [() => {}, () => (listed = true), () => publishOf(w, at(f, 0))];
  const r = asked(w, f, { actions }, ticks);
  const following = () => r.lines.filter((text) => text.startsWith("following "));
  assert.deepEqual(
    [await request(r.o), f.dispatched.length, following()],
    [`released v1.1.0 contains ${short(w.C2)}`, 1, ["following run 100, which asks for the same"]],
  );
});

void test("a dry run says so, and its last line never says released", async (t) => {
  const w = world(t);
  const f = fake(w);
  const r = asked(w, f, { publish: false }, [() => end(at(f, 0), "success")]);
  assert.equal(await request(r.o), `dry run: run 100 of release.yml passed for ${short(w.C2)}`);
  assert.deepEqual(
    [f.dispatched, w.tip("refs/heads/stable")],
    [[{ workflow: "release.yml", inputs: { publish: "false" } }], w.S0],
  );
  assert.equal(
    r.lines[0],
    "dry run: release.yml runs with publish=false, so stable does not move; pass --publish to release",
  );
});
