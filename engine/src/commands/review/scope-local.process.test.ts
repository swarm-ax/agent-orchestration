import { after, test } from "node:test";

import { createScopeFixture } from "./scope-related-harness.process.test.ts";

const fx = createScopeFixture();
after(() => fx.cleanup());
const other = fx.makeRepo("other", "https://github.com/team/other.git");
other.g("fetch", "-q", fx.mainRepo.dir, "HEAD");
const shared = { ...other, base: fx.mainRepo.base, head: fx.mainRepo.head };
const independent = fx.makeRepo(
  "isolated",
  "https://github.com/team/isolated.git",
  "- Repo-name: isolated\n",
);

for (const label of ["./pr-012", "./12", "./PR-12"]) {
  void test("foreign local evidence " + label, () => {
    const work = fx.writerScopeRow(label, shared);
    fx.runParity("shared commits", [work], { expectDefer: true, expectPyCode: 3 });
    fx.runParity("same project", [fx.writerScopeRow(label)]);
    fx.runParity("independent history", [fx.writerScopeRow(label, independent)]);
    const neighbour = fx.writerScopeRow("./pr-013", shared);
    fx.runParity("other number", [neighbour]);
    fx.runParity("reviewed neighbour", [
      neighbour,
      { ...neighbour, event: "review-round", result: "clean" },
    ]);
  });
}

void test("only a complete reviewed local identity can hold the range", () => {
  const topic = fx.writerScopeRow("topic", shared);
  const review = { ...topic, event: "review-round", result: "clean" };
  fx.runParity("unreviewed", [topic]);
  fx.runParity("reviewed", [topic, review]);
  for (const patch of [{ version: 2 }, { unexpected: true }]) {
    const ref_identity = { ...(topic.ref_identity as Record<string, unknown>), ...patch };
    const malformed = { ...topic, ref_identity };
    fx.runParity("unreviewed invalid", [malformed]);
    fx.runParity("valid plan alongside invalid evidence", [topic, review, malformed]);
    fx.runParity("reviewed invalid", [malformed, { ...review, ref_identity }], {
      expectDefer: true,
      expectPyCode: 0,
    });
  }
});

void test("another base does not resolve a shared commit with the checkout", () => {
  const label = "./pr-012";
  const work = fx.writerScopeRow(label, shared);
  fx.mainRepo.g("commit", "--allow-empty", "-qm", "later");
  const repo = { ...fx.mainRepo, base: fx.mainRepo.head, head: fx.mainRepo.g("rev-parse", "HEAD") };
  fx.runParity("checkout still has the commit", [work], {
    repo,
    expectDefer: true,
    expectPyCode: 3,
  });
  fx.runParity("same project on earlier base", [fx.writerScopeRow(label)], { repo });
  fx.runParity("independent earlier range", [fx.writerScopeRow(label, independent)], { repo });
  for (const pathRef of [
    "./plans/100%-done.md",
    "plans/50%25.md",
    "./a%2012",
    "./pr%2D12",
    "acme/widget%2312",
  ]) {
    fx.runParity(pathRef, [fx.writerScopeRow(pathRef, shared)], { repo });
    fx.runParity(pathRef, [fx.writerScopeRow(pathRef, independent)]);
  }
  fx.runParity("shared numeric token", [fx.writerScopeRow("./12%", shared)], {
    repo,
    expectDefer: true,
    expectPyCode: 3,
  });
  fx.runParity("independent numeric token", [fx.writerScopeRow("./12%", independent)], {
    expectDefer: true,
    expectPyCode: 0,
  });
});
