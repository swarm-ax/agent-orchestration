import assert from "node:assert/strict";
import { test } from "node:test";

import { authors } from "./cap-eligibility.ts";
import { PyValueError } from "./forge/errors.ts";
import type { RC } from "./node-reviews.ts";
import { fakeGit } from "./target-fake.test.ts";

void test("rev-list failure asks for the missing author history in the right checkout", () => {
  const calls: unknown[] = [];
  const rc = {
    pol: { lp: { repo: "demo", ref: "7" } },
    o: { env: {} },
    pre: { repoDir: "/repo dir" },
    git: fakeGit({}, calls),
  } as unknown as RC;
  const range = { base: "a".repeat(40), head: "b".repeat(40) };
  assert.throws(
    () => authors(rc, range, range),
    (e) =>
      e instanceof PyValueError &&
      e.message === "restore the review history with git -C '/repo dir' fetch --all",
  );
  assert.deepEqual(calls, [
    [
      "git",
      "--no-replace-objects",
      "rev-list",
      "--reverse",
      "--parents",
      range.base + ".." + range.head,
      "--",
    ],
  ]);
});

void test("scope evidence ignores ref metadata and equivalent cap reference spellings", () => {
  const base = "a".repeat(40);
  const head = "b".repeat(40);
  const ref = "github.com/org/demo#7";
  const repo = "demo";
  const author = {
    event: "implementation",
    role: "implementer",
    model: "demo-model",
    base,
    head,
    ref,
    repo,
  };
  const row = (extra: Record<string, string>) => new Map(Object.entries({ ...author, ...extra }));
  const rc = {
    o: { env: {} },
    pre: { repoDir: "/repo" },
    pol: { lp: { repo, ref, aliases: new Map() } },
    git: () => ({ code: 0, stdout: head + " " + base }),
    entries: [
      [0, row({})],
      [1, row({ ref_identity: "old", ref_shadow: "new" })],
      [2, row({ ref: "github.com/ORG/DEMO#7" })],
    ],
  } as unknown as RC;
  assert.equal(
    authors(rc, { base, head, implementer: "other" }, { base, head }).primary,
    author.model,
  );
});
