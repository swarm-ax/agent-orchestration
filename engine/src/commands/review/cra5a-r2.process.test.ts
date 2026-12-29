import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { test } from "node:test";

import { makeBox, makeRepo, NOW, pinUuid, runPython } from "./cra5a-fixtures.process.test.ts";
import { runReviewRoundCommand } from "./review-round-cli.ts";

const fetchRepo = "github.com/acme/widget";
const forge = fetchRepo + "#1";
const identity = {
  version: 1,
  kind: "pr",
  item_id: "1",
  authority: "github.com",
  repo_path: "acme/widget",
  proof: { fetch: fetchRepo },
};
const review = {
  event: "review-round",
  ref: forge,
  repo: "widget",
  result: "clean",
  run_id: "prior",
  ref_identity: identity,
};
const self = ["--self", "--run-id", "s1"];
function trial(row: object, args: string[]) {
  const { cwd } = makeRepo();
  const seed = JSON.stringify(row) + "\n";
  const { tsLedger, assets, env, gitCalls } = makeBox("", seed);
  const argv = [...args, "--repo-dir", cwd, "--now", NOW, "--ledger", tsLedger, "--assets", assets];
  const py = runPython(cwd, argv, env);
  const bytes = readFileSync(tsLedger, "utf8");
  writeFileSync(tsLedger, seed);
  const oracleCalls = gitCalls();
  const result = runReviewRoundCommand(argv, { cwd, env: { ...env, AO_ALLOW_PYTHON: "0" } });
  const defer = () => {
    assert.equal(result.status, "defer");
    assert.deepEqual(gitCalls(), oracleCalls);
    assert.equal(readFileSync(tsLedger, "utf8"), seed);
  };
  const parity = () => {
    assert.equal(result.status, "handled", JSON.stringify(result));
    assert.equal(result.exitCode, py.rc);
    assert.equal(result.stdout, py.stdout);
    assert.equal(readFileSync(tsLedger, "utf8"), bytes);
  };
  return { py, bytes, defer, parity };
}
for (const ref of ["PR-1", "#1", "acme/other#1"]) {
  void test("unverified self-review in another project: " + ref, (tc) => {
    pinUuid(tc);
    const t = trial({ event: "self-review", repo: "other", ref, run_id: "previous" }, [
      "--ref",
      forge,
      ...self,
    ]);
    assert.ok(t.py.stdout.includes("current=distinct shadow=unresolved"));
    assert.ok(t.bytes.includes("ref_shadow"));
    t.parity();
  });
}
for (const pad of [" ", "\u00a0"]) {
  void test("padded forge cap " + pad.charCodeAt(0), () => {
    const t = trial(review, ["--ref", pad + forge + pad, "--cap"]);
    assert.ok(t.py.stdout.includes("(0/3)"));
    t.defer();
  });
}
for (const event of ["gate", "usage", "quota-sample", "identity-correction", "skill"]) {
  void test("scope excludes " + event, () => {
    const row =
      event === "skill"
        ? { component: "skill:agent-orchestration", event: "custom", ref: forge }
        : { event, ref: event === "gate" ? "other/#1" : forge };
    trial({ ...row, repo: "other" }, [
      "--ref",
      event === "gate" ? "PR-1" : forge,
      "--cap",
    ]).parity();
  });
}
void test("a follow-up self-review ignores the previous round's gate", (t) => {
  pinUuid(t);
  trial(
    {
      event: "gate",
      repo: "widget",
      component: "skill:agent-orchestration",
      ref: "widget/" + forge,
    },
    ["--ref", forge, ...self],
  ).parity();
});
void test("invalid repo name precedes cross-project admission", () => {
  const t = trial({ event: "self-review", repo: "widget", ref: "topic", run_id: "prior" }, [
    "--ref",
    "topic",
    "--repo-name",
    "acme/widget",
    ...self,
  ]);
  assert.equal(t.py.rc, 1);
  t.parity();
});
for (const [name, id] of Object.entries({
  route: { ...identity, proof: { fetch: fetchRepo, route: "issues" } },
  proof: { ...identity, proof: { fetch: fetchRepo, extra: true } },
  fetch: { ...identity, proof: { fetch: "github.com/acme/other" } },
  identity: { ...identity, extra: true },
})) {
  void test("invalid prior identity: " + name, () => {
    const t = trial({ ...review, ref_identity: id }, ["--ref", forge, "--cap"]);
    assert.ok(t.py.stdout.includes("current=same shadow=unresolved"));
    t.defer();
  });
}

void test("padding cannot replay a cap decision before resolving mixed identities", () => {
  const t = trial({ ...review, event: "review-cap", decision: "close-and-redesign" }, [
    "--ref",
    " " + forge + " ",
    "--cap",
  ]);
  assert.equal(t.py.rc, 3);
  assert.ok(t.py.stdout.includes("inspect identity with"));
  t.defer();
});
