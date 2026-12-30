// #617 P4a: the commands review-round renders and the ref it records, against the real Python.
// `_review_fix_command` runs under the round's change snapshot, whose raw `--ref` `_input_ref` puts
// back for a URL ledger key; `_review_checkout_ref` runs over real checkouts with and without the
// forge item's fetch remote, inside and outside the snapshot's root.
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import fc from "fast-check";

import { answer, git, scratch } from "../../../tooling/process-fixtures/review-inputs.fixture.ts";
import { checkoutGit } from "../../review-pack/hermetic-git.ts";
import { reviewCheckoutRef, reviewFixCommand } from "./entry.ts";
import type { FixSpec } from "./entry.ts";
import { python } from "./turn-harness.process.test.ts";

const body = String.raw`
def fix(a, spec):
    ns = types.SimpleNamespace(**a)
    rebase = tuple(spec["rebase"]) if spec["rebase"] is not None else None
    with core._refs.change_input(core, ns):
        return core._review_fix_command(ns, spec["repoDir"], spec["repo"], spec["ref"], spec["base"],
                                        spec["head"], delta=spec["delta"], rebase=rebase,
                                        resolves=spec["resolves"])

def checkout_ref(root, ref, change_root):
    ns = types.SimpleNamespace(cmd="review-round", ref=ref, repo_dir=change_root, repo=None, repo_name=None)
    with core._refs.change_input(core, ns):
        return core._review_checkout_ref(root, ref)

OPS = {"fix": fix, "checkout_ref": checkout_ref}
`;

const [A, B] = ["a".repeat(40), "b".repeat(40)];
const RUN = fc.constantFrom("r1", "run 2", "it's", "", "codex:gpt-5@high:abc");
const value = fc.oneof(
  { weight: 99, arbitrary: fc.constantFrom<unknown>(null, "", A, B, "HEAD~1") },
  { weight: 1, arbitrary: fc.constant<unknown>(7) },
);
const optional = (...values: string[]) =>
  fc.option(fc.constantFrom(...values), { nil: undefined, freq: 2 });
const FIX = fc.record({
  a: fc.record({
    cmd: fc.constant("review-round"),
    ref: fc.constantFrom(
      "PR-1",
      "https://github.com/O/R/pull/5",
      " https://github.com/o/r/pull/7 ",
      "github.com/o/r#5",
      "HTTPS://x.example/z",
      "a b",
    ),
    repo_dir: fc.constant(null),
    repo: fc.constant(null),
    repo_name: fc.constant(null),
    assets: optional("", "/a b.yaml", "/assets.yaml"),
    catalog: optional("/catalog.yaml"),
    ledger: optional("", "/l.jsonl"),
    current_harness: optional("", "t3", "co dex"),
  }),
  spec: fc.record({
    repoDir: fc.constantFrom("/w", "/work tree", "."),
    repo: fc.constantFrom("", "o-r", "github.com/o/r"),
    ref: fc.constantFrom(
      "PR-1",
      "https:-github.com-o-r-pull-5",
      "HTTP:-x",
      "main",
      "a'b",
      "ahttps:-x",
    ),
    base: value,
    head: value,
    delta: value,
    rebase: fc.oneof(
      { weight: 60, arbitrary: fc.constant(null) },
      { weight: 40, arbitrary: fc.constant<readonly [unknown, unknown]>([A, B]) },
      { weight: 1, arbitrary: fc.constant<readonly [unknown, unknown]>([A, 5]) },
    ),
    resolves: fc.array(RUN, { maxLength: 3 }),
  }),
});

void test("the fix command matches _review_fix_command under the round's change snapshot (P4a)", () => {
  const cases = fc.sample(FIX, { seed: 4, numRuns: 2400 }).map(
    (item) =>
      JSON.parse(JSON.stringify(item)) as {
        a: Record<string, unknown>;
        spec: FixSpec;
      },
  );
  const answers = python(
    body,
    cases.map(({ a, spec }) => ["fix", a, spec]),
  );
  let deferred = 0;
  for (const [index, { a, spec }] of cases.entries()) {
    const ours = answer(() => reviewFixCommand(a, spec));
    if (ours === "deferred") {
      deferred++;
      continue;
    }
    assert.deepEqual(ours, answers[index], JSON.stringify({ a, spec }));
  }
  assert.ok(deferred < cases.length * 0.05, `deferred ${deferred}`);
  assert.ok(deferred > 0, "a non-string value defers");
});

/** Checkouts with the forge item's remote, with others only, with none, and a plain folder. */
function checkouts(top: string): string[] {
  const remotes: Record<string, (readonly [string, string])[]> = {
    github: [["origin", "https://github.com/O/R.git"]],
    mixed: [
      ["origin", "https://gitlab.com/g/p.git"],
      ["up", "git@github.com:o/r.git"],
    ],
    bare: [],
  };
  const roots = Object.entries(remotes).map(([name, list]) => {
    const dir = join(top, name);
    mkdirSync(dir);
    git(dir, "init", "-q");
    for (const [remote, url] of list) git(dir, "remote", "add", remote, url);
    return dir;
  });
  const plain = join(top, "plain");
  mkdirSync(plain);
  return [...roots, plain];
}

void test("the checkout ref matches _review_checkout_ref over real fetch remotes (P4a)", () => {
  scratch("ao-p4a-ref-", (top) => {
    const roots = checkouts(top);
    const REF = fc.record({
      root: fc.constantFrom(...roots),
      ref: fc.constantFrom(
        "github.com/o/r#5",
        " github.com/o/r#5 ",
        "github.com/O/R#5",
        "gitlab.com/g/p#3",
        "gitlab.com/G/P#3",
        "main",
        "PR-1",
        "pr-2",
        "a.b/c#4",
        "x y",
        "github.com/o/r#05",
        "",
        " \u3000",
      ),
      inside: fc.boolean(),
    });
    const cases = fc.sample(REF, { seed: 5, numRuns: 400 });
    const answers = python(
      body,
      cases.map(({ root, ref, inside }) => ["checkout_ref", root, ref, inside ? root : top]),
    );
    const kept = new Set<string>();
    for (const [index, { root, ref }] of cases.entries()) {
      const ours = answer(() =>
        reviewCheckoutRef(checkoutGit({ cwd: root, env: { PATH: process.env.PATH } }), ref),
      );
      assert.deepEqual(ours, answers[index], JSON.stringify({ root, ref }));
      if (Array.isArray(ours) && ours[1] === ref.trim() && ref.includes("#")) kept.add(root);
    }
    assert.ok(kept.size >= 2, "a forge ref is kept where a fetch remote names its repository");
  });
});
