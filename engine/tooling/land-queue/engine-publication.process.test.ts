import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test, type TestContext } from "node:test";

import { GREEN, job } from "./coordinator-harness.process.test.ts";
import { candidateSourceHash, prebuildable, producerRecord } from "./engine-publication.ts";
import { createGitHub, GitHubError, type CommitStatus } from "./github.ts";
import { DONE, liveFixture } from "./live-harness.process.test.ts";

const HASH = "a".repeat(64);
const ARTIFACT = "4711";
const DIGEST = "d".repeat(64);
const BUILT = { sourceHash: HASH, artifact: ARTIFACT, digest: DIGEST };
const REUSED = { sourceHash: HASH, artifact: "", digest: "" };
const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

const MINUTE = 60_000;
type Engine = { published: boolean; conclusion: string | undefined };
async function batch(
  t: TestContext,
  engine: Partial<Engine> = {},
  file = "f1",
  arrange: (f: ReturnType<typeof liveFixture>) => void = () => undefined,
) {
  const f = liveFixture(t);
  const state: Engine = { published: false, conclusion: "success", ...engine };
  const statuses: CommitStatus[] = [];
  const skill = {
    "skills/agent-orchestration/SKILL.md": '---\nmetadata:\n  version: "1.0.0"\n---\n',
  };
  for (const [path, text] of Object.entries(skill)) f.moveMain(path, text);
  arrange(f);
  f.open(1, { file });
  const plan = await f.plan(10);
  f.deps.sleep = (ms) => Promise.resolve(void f.advance(ms));
  const { github, actions } = f.deps;
  const post = github.postStatus;
  github.postStatus = (sha, status) => {
    statuses.push(status);
    return post(sha, status);
  };
  github.releasePublished = () => Promise.resolve(state.published);
  github.findDispatchedRun = (workflow) =>
    Promise.resolve(workflow === "engine-publish.yml" ? 900 : undefined);
  github.dispatchWorkflow = async (workflow, ref, match, inputs) => {
    const sent = { batchId: match.batchId, inputs: inputs as Record<string, string> };
    if (workflow !== "engine-publish.yml") f.dispatches.push(sent);
    if (workflow !== "engine-publish.yml") return undefined;
    assert.equal(ref, "main");
    f.before.get("lookup")?.();
    await (match as { confirm?: () => Promise<void> }).confirm?.();
    f.dispatches.push(sent);
    f.before.get("publish")?.();
    return undefined;
  };
  // Run 900 is the publication; every other run is a land queue turn.
  actions.run = (id) =>
    Promise.resolve(
      id !== 900
        ? f.runs.get(id)
        : state.conclusion === undefined
          ? { status: "in_progress", run_attempt: 1 }
          : { status: "completed", run_attempt: 1, conclusion: state.conclusion },
    );
  const published = () => f.dispatches.filter((sent) => sent.inputs["request_id"] !== undefined);
  return { f, state, statuses, published, plan };
}

void test("a published release is still dispatched, then lands on the run's success", async (t) => {
  const { f, published } = await batch(t, { published: true });
  const candidate = f.active().candidateSha;
  assert.match(await f.finalize(10, GREEN, { engine: REUSED }), /^LANDED/mu);
  assert.deepEqual(published(), [
    {
      batchId: "land-10-1",
      inputs: {
        ref: candidate,
        publish: "true",
        land_run_id: "10",
        prebuilt_artifact: "",
        prebuilt_digest: "",
        request_id: "land-10-1",
      },
    },
  ]);
  assert.equal(f.tip(), candidate);
});

// A release for source B beside an attestation of this identity for source A, or an untrusted
// entry, looks present. Only engine-publish.yml verifies which engine it names, and it refuses.
void test("a release the publisher cannot verify for this identity lands nothing", async (t) => {
  const { f, published } = await batch(t, { published: true, conclusion: "failure" });
  const main = f.tip();
  const finalize = f.finalize(10, GREEN, { engine: REUSED });
  await assert.rejects(finalize, /engine not published, nothing landed/u);
  assert.equal(published().length, 1);
  assert.equal(f.tip(), main);
});

void test("the certificate records the run attempt, batch ref and artifact", async (t) => {
  const { f, statuses, published } = await batch(t);
  await f.finalize(10, GREEN, { engine: BUILT, runAttempt: 2 });
  const record = sha256(`refs/heads/land/batch-b10\n${ARTIFACT}\n${DIGEST}\n`);
  assert.deepEqual(statuses, [
    {
      state: "success",
      context: "ao-land-certified",
      description: `ao-producer-v1 ${record}`,
      target_url: "https://github.test/run/attempts/2",
    },
  ]);
  assert.equal(published()[0]?.inputs["prebuilt_artifact"], ARTIFACT);
  assert.equal(published()[0]?.inputs["request_id"], "land-10-2");
  // An input that is not passed is an empty line, as guard 4 prints it.
  assert.equal(
    producerRecord("refs/heads/land/batch-b10", REUSED),
    `ao-producer-v1 ${sha256("refs/heads/land/batch-b10\n\n\n")}`,
  );
});

void test("a failed or slow publication lands nothing and uses the infrastructure budget", async (t) => {
  for (const conclusion of ["failure", undefined]) {
    const { f } = await batch(t, { conclusion });
    const main = f.tip();
    const finalize = () => f.finalize(10, GREEN, { engine: BUILT });
    await assert.rejects(finalize(), /engine not published, nothing landed[^]*RETRY/u);
    assert.equal(f.tip(), main);
    assert.equal(f.active().infraRetries, 1);
    await assert.rejects(finalize(), /BACKOFF/u);
    assert.ok((f.active().notBeforeMs ?? 0) > f.deps.now());
    assert.deepEqual(f.comments, []);
    assert.deepEqual(f.pulls[0]?.labels, ["land"]);
  }
});

void test("an unknown source hash lands nothing and is planned again without a rerun", async (t) => {
  const { f, published } = await batch(t);
  const main = f.tip();
  const engine = { ...BUILT, sourceHash: "" };
  await assert.rejects(f.finalize(10, GREEN, { engine }), /source hash is unknown[^]*BACKOFF/u);
  assert.deepEqual(published(), []);
  assert.equal(f.tip(), main);
  f.advance(6 * MINUTE);
  f.runs.set(10, DONE);
  assert.equal((await f.plan(11)).outputs["has_batch"], "true");
  assert.equal(f.events().filter((line) => line.startsWith("rerun")).length, 0);
  assert.equal(f.active().validationRunId, 11);
});

void test("a failed publication of a known hash reruns the failed jobs", async (t) => {
  const { f } = await batch(t, { conclusion: "failure" });
  await assert.rejects(f.finalize(10, GREEN, { engine: BUILT }), /RETRY/u);
  f.runs.set(10, DONE);
  await f.plan(11);
  assert.deepEqual(
    f.events().filter((line) => line.startsWith("rerun")),
    ["rerun 10"],
  );
});

void test("the backoff counts from the failure after slow publication calls", async (t) => {
  const { f } = await batch(t, { conclusion: undefined });
  const run = f.deps.actions.run;
  f.deps.actions.run = (id) => {
    f.advance(MINUTE);
    return run(id);
  };
  await assert.rejects(f.finalize(10, GREEN, { engine: BUILT }), /RETRY/u);
  const started = f.deps.now();
  await assert.rejects(f.finalize(10, GREEN, { engine: BUILT }), /timed out[^]*BACKOFF/u);
  // The wall clock ends the wait, not a count of sleeps.
  assert.ok(f.deps.now() - started <= 12 * MINUTE);
  assert.equal(f.active().notBeforeMs, f.deps.now() + 5 * MINUTE);
});

void test("a call that hangs past the deadline still saves the retry state", async (t) => {
  const { f } = await batch(t);
  f.deps.actions.run = () => {
    f.advance(10 * MINUTE - 20);
    return new Promise(() => undefined);
  };
  await assert.rejects(f.finalize(10, GREEN, { engine: BUILT }), /timed out[^]*RETRY/u);
  assert.equal(f.active().infraRetries, 1);
});

void test("a moved main is refused before any status or publication", async (t) => {
  const { f, statuses, published } = await batch(t);
  f.moveMain();
  assert.match(await f.finalize(10, GREEN, { engine: BUILT }), /main moved during validation/u);
  assert.deepEqual([statuses, published()], [[], []]);
});

void test("a hold that arrives after the statuses stops the publication", async (t) => {
  for (const file of ["f1", "engine-publish.yml", ".github/workflows/engine-publish.yml"]) {
    const { f, published } = await batch(t, {}, file);
    const main = f.tip();
    f.before.set("postStatus", () => f.edit(1, { labels: ["land", "hold"] }));
    assert.match(await f.finalize(10, GREEN, { engine: BUILT }), /NOT certifiable[^]*hold-label/u);
    assert.deepEqual(published(), []);
    assert.equal(f.tip(), main);
  }
});

void test("a hold that arrives during the publication stops the landing", async (t) => {
  const { f } = await batch(t);
  const main = f.tip();
  f.before.set("publish", () => f.edit(1, { labels: ["land", "hold"] }));
  assert.match(await f.finalize(10, GREEN, { engine: BUILT }), /NOT certifiable[^]*hold-label/u);
  assert.equal(f.tip(), main);
});

void test("a hold that arrives during the retarget stops the push", async (t) => {
  // Without a publication, after one, and for a release that is only reused.
  for (const engine of [undefined, BUILT, REUSED]) {
    const { f } = await batch(t, { published: engine === REUSED }, "f1", (fixture) => {
      fixture.open(5);
      fixture.open(6, { baseRef: "b5" });
    });
    const main = f.tip();
    f.before.set("retarget 6", () => f.edit(5, { labels: ["land", "hold"] }));
    const log = await f.finalize(10, GREEN, engine === undefined ? {} : { engine });
    assert.match(log, /NOT certifiable[^]*#5: hold-label[^]*#6 ejected: ancestor-ejected:#5/u);
    assert.equal(f.tip(), main);
    assert.equal(f.pulls.find((pull) => pull.number === 6)?.baseRef, "b5");
  }
});

void test("a batch that changes the producer is left to the push run", async (t) => {
  const { f, published } = await batch(t, {}, "engine-publish.yml");
  const { baseSha, candidateSha } = f.active();
  assert.equal(prebuildable(f.repo, baseSha, candidateSha), true);
  const changed = await batch(t);
  changed.f.moveMain("engine/tooling/engine-source-hash.ts", "export {};\n");
  const main = changed.f.tip();
  assert.equal(prebuildable(changed.f.bare, `${main}~1`, main), false);
  assert.deepEqual(published(), []);
});

void test("a verified producer change lands without a publication, and a broken one does not", async (t) => {
  const producer = "engine/tooling/build-identity.ts";
  for (const sourceHash of [HASH, ""]) {
    const { f, published } = await batch(t, {}, producer);
    const candidate = f.active().candidateSha;
    const green = { ...GREEN, "engine-build": "success" } as const;
    const engine = { sourceHash, artifact: "", digest: "" };
    assert.match(await f.finalize(10, green, { engine }), /^LANDED/mu);
    assert.deepEqual([f.tip(), published()], [candidate, []]);
  }
  const { f, published } = await batch(t, {}, producer);
  const main = f.tip();
  f.fail(
    job({
      name: "engine-build / build (linux-x64)",
      steps: [
        {
          name: "Verify executable identities and smoke-test musl and Node",
          conclusion: "failure",
        },
      ],
    }),
  );
  const red = { ...GREEN, "engine-build": "failure" } as const;
  assert.match(await f.finalize(10, red, { engine: REUSED }), /^FAIL: functional-defect/mu);
  assert.deepEqual([f.tip(), published()], [main, []]);
  assert.deepEqual(f.pulls[0]?.labels, []);
});

// The fixture's workflowSha is the first commit of main, so this change makes the run stale.
const newerBuilder = (f: ReturnType<typeof liveFixture>) =>
  void f.moveMain(".github/workflows/engine-build.yml", "name: newer\n");

void test("a run with older build workflows replans and blames no pull", async (t) => {
  const { f, statuses, published } = await batch(t, {}, "f1", newerBuilder);
  const main = f.tip();
  const log = await f.finalize(10, GREEN, { engine: BUILT });
  assert.match(log, /older build workflows than main; no pull is blamed/u);
  assert.deepEqual([statuses, published(), f.comments], [[], [], []]);
  assert.equal(f.tip(), main);
  assert.deepEqual(f.pulls[0]?.labels, ["land"]);
  assert.equal(f.wal()?.batchId, null);
  assert.equal(f.dispatches.length, 1, "the next turn starts at the current main");
});

void test("a run with older build workflows never lands a producer change unverified", async (t) => {
  // Neither a release of the hash by main's rules nor an unknown hash stands in for the build.
  for (const engine of [REUSED, { ...REUSED, sourceHash: "" }]) {
    const producer = "engine/tooling/build-identity.ts";
    const { f, statuses, published } = await batch(t, { published: true }, producer, newerBuilder);
    const { baseSha, candidateSha } = f.active();
    assert.equal(prebuildable(f.repo, baseSha, candidateSha), false);
    const main = f.tip();
    const log = await f.finalize(10, GREEN, { engine });
    assert.match(log, /older build workflows than main; no pull is blamed/u);
    assert.deepEqual([statuses, published(), f.comments], [[], [], []]);
    assert.equal(f.tip(), main);
    assert.deepEqual(f.pulls[0]?.labels, ["land"]);
    assert.equal(f.wal()?.batchId, null);
    assert.equal(f.dispatches.length, 1, "the next turn starts at the current main");
  }
});

void test("a run with older build workflows reuses a release without its artifact", async (t) => {
  const { f, statuses, published } = await batch(t, { published: true }, "f1", newerBuilder);
  assert.match(await f.finalize(10, GREEN, { engine: BUILT }), /^LANDED/mu);
  assert.equal(published()[0]?.inputs["prebuilt_artifact"], "");
  assert.equal(published()[0]?.inputs["prebuilt_digest"], "");
  const record = producerRecord("refs/heads/land/batch-b10", REUSED);
  assert.equal(statuses[0]?.description, record);
});

void test("a candidate that cannot be hashed is split until its pull is ejected", async (t) => {
  const { f, published, plan } = await batch(t, {}, "f1", (fixture) => {
    fixture.deps.sealEnabled = true;
    fixture.moveMain("engine/src/native.ts", "export {};\n");
    fixture.open(2, { file: "engine/src/native.ts", text: "const = ;\n" });
  });
  assert.equal(plan.outputs["has_batch"], "true");
  assert.match(
    plan.lines.join("\n"),
    /Seal skipped for #[^\n]*parse error in engine\/src\/native\.ts[^\n]*\naction: fix the reported source/u,
  );
  const main = f.tip();
  // What the plan step and the certification job make of one candidate.
  const engineOf = (lane?: 0 | 1) => {
    try {
      return { ...BUILT, sourceHash: candidateSourceHash(f.bare, f.active(lane).candidateSha) };
    } catch (error) {
      assert.match(String(error), /parse error in engine\/src\/native\.ts/u);
      return { sourceHash: "", artifact: "", digest: "", defect: true };
    }
  };
  assert.match(await f.finalize(10, GREEN, { engine: engineOf() }), /^FAIL: functional-defect/mu);
  assert.deepEqual([f.tip(), published()], [main, []]);
  f.runs.set(11, { status: "in_progress", run_attempt: 1 });
  f.runs.set(12, { status: "in_progress", run_attempt: 1 });
  const left = await f.probe(11, 0);
  const right = await f.probe(12, 1);
  await f.finalize(12, GREEN, {
    ...right,
    command: "finalize",
    candidateSha: f.active(1).candidateSha,
    engine: engineOf(1),
  });
  assert.deepEqual(f.pulls.find((pull) => pull.number === 2)?.labels, []);
  assert.equal(f.tip(), main);
  const healthy = f.active(0).candidateSha;
  await f.finalize(11, GREEN, {
    ...left,
    command: "finalize",
    candidateSha: healthy,
    engine: engineOf(0),
  });
  assert.equal(f.tip(), healthy);
  assert.equal(f.wal()?.batchId, null);
});

void test("eligibility lost during the run lookup sends no dispatch", async (t) => {
  const { f, published } = await batch(t);
  const main = f.tip();
  f.before.set("lookup", () => f.edit(1, { labels: ["land", "hold"] }));
  assert.match(await f.finalize(10, GREEN, { engine: BUILT }), /NOT certifiable[^]*hold-label/u);
  assert.deepEqual(published(), []);
  assert.equal(f.tip(), main);
});

void test("main that moves during the confirmation's pull lookup sends no dispatch", async (t) => {
  const { f, published } = await batch(t);
  const { openPulls } = f.deps.github;
  let moved = "";
  f.before.set("lookup", () => {
    f.deps.github.openPulls = () => {
      f.deps.github.openPulls = openPulls;
      f.moveMain();
      moved = f.tip();
      return openPulls();
    };
  });
  assert.match(await f.finalize(10, GREEN, { engine: BUILT }), /main moved during validation/u);
  assert.notEqual(moved, "");
  assert.deepEqual(published(), []);
  assert.equal(f.tip(), moved);
});

void test("the dispatch is confirmed after the run lookup and never sent late", async () => {
  for (const [late, refused] of [
    [false, false],
    [true, false],
    [false, true],
  ] as const) {
    let now = 0;
    const calls: string[] = [];
    const github = createGitHub({
      repo: "o/r",
      token: "t",
      now: () => now,
      transport: (_, init) => {
        calls.push(String(init.method));
        const body = init.method === "GET" ? JSON.stringify({ workflow_runs: [] }) : null;
        return Promise.resolve(new Response(body, { status: body === null ? 204 : 200 }));
      },
    });
    const confirm = () => {
      calls.push("confirm");
      if (late) now = 1000;
      return refused ? Promise.reject(new Error("held")) : Promise.resolve();
    };
    const match = { batchId: "b", deadline: 1000, confirm };
    const sent = github.dispatchWorkflow("engine-publish.yml", "main", match, {});
    if (late || refused) await assert.rejects(sent, late ? /deadline/u : /held/u);
    else await sent;
    assert.deepEqual(calls, ["GET", "confirm", ...(late || refused ? [] : ["POST"])]);
  }
});

void test("a failed release lookup of a stale run uses the publication retries", async (t) => {
  const { f, statuses, published } = await batch(t, {}, "f1", newerBuilder);
  f.deps.github.releasePublished = () => Promise.reject(new GitHubError(500, "failed (500)"));
  const main = f.tip();
  const finalize = () => f.finalize(10, GREEN, { engine: BUILT });
  await assert.rejects(finalize(), /engine not published[^]*500[^]*RETRY/u);
  assert.equal(f.active().infraRetries, 1);
  await assert.rejects(finalize(), /BACKOFF/u);
  assert.ok((f.active().notBeforeMs ?? 0) > f.deps.now());
  assert.deepEqual([statuses, published(), f.comments], [[], [], []]);
  assert.equal(f.tip(), main);
});
