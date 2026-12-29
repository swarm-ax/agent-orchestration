import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test, type TestContext } from "node:test";

import { GREEN } from "./coordinator-harness.process.test.ts";
import { prebuildable, producerRecord } from "./engine-publication.ts";
import type { CommitStatus } from "./github.ts";
import { liveFixture } from "./live-harness.process.test.ts";

const HASH = "a".repeat(64);
const ARTIFACT = "4711";
const DIGEST = "d".repeat(64);
const BUILT = { sourceHash: HASH, artifact: ARTIFACT, digest: DIGEST };
const REUSED = { sourceHash: HASH, artifact: "", digest: "" };
const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

type Engine = { published: boolean; attested: boolean; conclusion: string | undefined };
async function batch(t: TestContext, engine: Partial<Engine> = {}, file = "f1") {
  const f = liveFixture(t);
  const state: Engine = { published: false, attested: false, conclusion: "success", ...engine };
  const statuses: CommitStatus[] = [];
  const skill = {
    "skills/agent-orchestration/SKILL.md": '---\nmetadata:\n  version: "1.0.0"\n---\n',
  };
  for (const [path, text] of Object.entries(skill)) f.moveMain(path, text);
  f.open(1, { file });
  await f.plan(10);
  const { github, actions } = f.deps;
  const post = github.postStatus;
  github.postStatus = (sha, status) => {
    statuses.push(status);
    return post(sha, status);
  };
  github.releasePublished = () => Promise.resolve(state.published);
  github.identityAttested = () => Promise.resolve(state.attested);
  github.findDispatchedRun = (workflow) =>
    Promise.resolve(workflow === "engine-publish.yml" ? 900 : undefined);
  github.dispatchWorkflow = (workflow, ref, match, inputs) => {
    f.dispatches.push({ batchId: match.batchId, inputs: inputs as Record<string, string> });
    if (workflow !== "engine-publish.yml") return Promise.resolve(undefined);
    assert.equal(ref, "main");
    f.before.get("publish")?.();
    state.attested = state.conclusion === "success";
    return Promise.resolve(undefined);
  };
  actions.run = () =>
    Promise.resolve(
      state.conclusion === undefined
        ? { status: "in_progress", run_attempt: 1 }
        : { status: "completed", run_attempt: 1, conclusion: state.conclusion },
    );
  const published = () => f.dispatches.filter((sent) => sent.inputs["request_id"] !== undefined);
  return { f, state, statuses, published };
}

void test("a published engine without its attestation is still dispatched, then lands", async (t) => {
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

void test("a published and attested engine dispatches nothing", async (t) => {
  const { f, published } = await batch(t, { published: true, attested: true });
  assert.match(await f.finalize(10, GREEN, { engine: REUSED }), /^LANDED/mu);
  assert.deepEqual(published(), []);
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

void test("an unknown source hash lands nothing", async (t) => {
  const { f, published } = await batch(t);
  const engine = { ...BUILT, sourceHash: "" };
  await assert.rejects(f.finalize(10, GREEN, { engine }), /source hash is unknown/u);
  assert.deepEqual(published(), []);
});

void test("a moved main is refused before any status or publication", async (t) => {
  const { f, statuses, published } = await batch(t);
  f.moveMain();
  assert.match(await f.finalize(10, GREEN, { engine: BUILT }), /main moved during validation/u);
  assert.deepEqual([statuses, published()], [[], []]);
});

void test("a hold that arrives during the publication stops the landing", async (t) => {
  const { f } = await batch(t);
  const main = f.tip();
  f.before.set("publish", () => f.edit(1, { labels: ["land", "hold"] }));
  assert.match(await f.finalize(10, GREEN, { engine: BUILT }), /NOT certifiable[^]*hold-label/u);
  assert.equal(f.tip(), main);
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
