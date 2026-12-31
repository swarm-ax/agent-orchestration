// What a cap update may read, fetch and answer after its range moves (#3497).
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import { test } from "node:test";

import { capFixture, type Row } from "./cap-landing-fixture.test.ts";
import { findings, ref } from "./full-range-fixture.process.test.ts";

const landed = (fx: ReturnType<typeof capFixture>): Row[] => [
  ...fx.rounds(2, findings),
  fx.cap({ worker_run: "final" }),
  { ...fx.first, implementer: "alpha", cap_decision: "land", run_id: "final" },
];

for (const variant of ["reviewed", "later", "path"])
  void test("non-UTF-8 cap patch " + variant, (t) => {
    const fx = capFixture(t, { max_rounds: 2 });
    fx.git("config", "core.quotepath", "false");
    const rows = landed(fx);
    const name = variant === "path" ? "café.txt" : "menu.txt";
    writeFileSync(Buffer.from(fx.repo + "/" + name, "latin1"), Buffer.from("café\n", "latin1"));
    fx.git("add", "-A");
    fx.git("commit", "-qm", "menu");
    if (variant === "reviewed") {
      const head = fx.git("rev-parse", "HEAD");
      for (const row of rows) row.head = head;
      fx.commit("later.ts");
    }
    const path = variant === "path" ? "caf\\xe9.txt" : variant === "reviewed" ? "later.ts" : name;
    fx.parity(rows, 3, "the PR patch changed after the cap (" + path + ")");
  });

/** The PR edits README.md, whose blob on the old base only a patch read needs. */
function editedReadme(fx: ReturnType<typeof capFixture>, mode = 0o644) {
  const edit = (file: string, text: string) => {
    writeFileSync(fx.repo + "/" + file, text);
    fx.git("add", file);
    fx.git("commit", "-qm", "edit " + file);
    return fx.git("rev-parse", "HEAD");
  };
  chmodSync(fx.repo + "/README.md", mode);
  const head = edit("README.md", "edited\n");
  const rows = landed(fx).map((row): Row => ({ ...row, head }));
  fx.git("checkout", "-q", "--detach", fx.base);
  const base = fx.commit("upstream");
  fx.git("cherry-pick", fx.base + ".." + head);
  return { rows, base, edit };
}

/** Turn the checkout into a blobless clone that misses the old README.md. */
function blobless(fx: ReturnType<typeof capFixture>, reachable: boolean) {
  const remote = fx.ledger.replace("ledger.jsonl", "remote.git");
  execFileSync("git", ["clone", "-q", "--bare", fx.repo, remote], { env: fx.env });
  for (const key of ["uploadpack.allowFilter", "uploadpack.allowAnySHA1InWant"])
    execFileSync("git", ["-C", remote, "config", key, "true"], { env: fx.env });
  const blob = fx.git("rev-parse", fx.base + ":README.md");
  const loose = "/.git/objects/" + blob.slice(0, 2) + "/" + blob.slice(2);
  renameSync(fx.repo + loose, fx.ledger + ".blob");
  fx.git("config", "core.repositoryformatversion", "1");
  fx.git("config", "extensions.partialClone", "lazy");
  fx.git("config", "remote.lazy.url", "file://" + remote + (reachable ? "" : ".gone"));
  fx.git("config", "remote.lazy.promisor", "true");
  fx.git("config", "remote.lazy.partialclonefilter", "blob:none");
  const objects = fx.repo + "/.git/objects";
  return () => readdirSync(objects, { recursive: true }).map(String).sort();
}

// A preserved patch reads no `git diff`, in Python or here.
for (const reachable of [true, false])
  void test("a clean rebase in a blobless clone fetches nothing: " + String(reachable), (t) => {
    const fx = capFixture(t, { max_rounds: 2 });
    const { rows, base } = editedReadme(fx);
    const objects = blobless(fx, reachable);
    const before = objects();
    fx.parity(rows, 3, "dispatch the selected reviewer", base);
    assert.deepEqual(objects(), before);
  });

void test("a clean rebase ignores a diff configuration that Git cannot read", (t) => {
  const fx = capFixture(t, { max_rounds: 2 });
  const { rows, base } = editedReadme(fx);
  fx.git("config", "diff.orderFile", fx.repo + "/missing-order");
  fx.parity(rows, 3, "dispatch the selected reviewer", base);
});

for (const broken of ["blob", "order"])
  void test("a changed patch without its diff defers before the replay: " + broken, (t) => {
    const fx = capFixture(t, { max_rounds: 2 });
    const { rows, base, edit } = editedReadme(fx);
    edit("later.ts", "later\n");
    const objects = broken === "blob" ? blobless(fx, true) : undefined;
    if (!objects) fx.git("config", "diff.orderFile", fx.repo + "/missing-order");
    const before = objects?.();
    const { actual } = fx.native(rows, base);
    assert.equal(actual.status, "defer", JSON.stringify(actual));
    assert.deepEqual(objects?.(), before);
  });

/** The checkout's own objects stay as they were, and both engines give the same answer. */
function untouched(
  fx: ReturnType<typeof capFixture>,
  input: { rows: Row[]; base: string; objects: () => string[] },
  pattern: string,
) {
  const before = input.objects();
  const { actual } = fx.native(input.rows, input.base);
  assert.equal(actual.status, "handled", JSON.stringify(actual));
  assert.deepEqual(input.objects(), before);
  return fx.parity(input.rows, 3, pattern, input.base);
}

// The probe cannot judge a mode change, so only the replay finds the changed patch. Python then
// reads it, and its answer without one is known too: nothing defers after the replay.
for (const broken of ["fetched", "offline", "order"])
  void test("a changed patch that only the replay finds: " + broken, (t) => {
    const fx = capFixture(t, { max_rounds: 2 });
    const { rows, base } = editedReadme(fx, 0o755);
    fx.commit("later.ts");
    const objects = blobless(fx, broken === "fetched");
    if (broken === "order") fx.git("config", "diff.orderFile", fx.repo + "/missing-order");
    const pattern = broken === "fetched" ? "(later.ts)" : "--close-and-redesign";
    untouched(fx, { rows, base, objects }, pattern);
  });

// A merge absent from the reviewed range needs an author, or proof that Git made it alone.
for (const variant of ["clean", "edited", "octopus", "fetched", "offline"])
  void test("a merge of the new base after the cap: " + variant, (t) => {
    const fx = capFixture(t, { max_rounds: 2 });
    const { rows, base, edit } = editedReadme(fx);
    fx.git("checkout", "-q", "feat");
    if (variant === "octopus") {
      fx.git("branch", "side", fx.base);
      fx.git("checkout", "-q", "side");
      edit("side", "side\n");
      fx.git("checkout", "-q", "feat");
      fx.git("merge", "-q", "--no-edit", base, "side");
    } else fx.git("merge", "-q", "--no-edit", base);
    if (variant === "edited") {
      // The merge differs from Git's own, and a later commit restores the reviewed patch.
      writeFileSync(fx.repo + "/upstream", "mine\n");
      fx.git("commit", "-qa", "--amend", "--no-edit");
      edit("upstream", "new content\n");
    }
    const partial = variant === "fetched" || variant === "offline";
    const objects = partial ? blobless(fx, variant === "fetched") : () => [];
    const pattern =
      variant === "octopus"
        ? "patch changed after the cap (side)"
        : variant === "edited"
          ? "run orch.py scope --repo"
          : "dispatch the selected reviewer";
    untouched(fx, { rows, base, objects }, pattern);
  });

for (const variant of ["matching", "other base", "other item", "reviewer"])
  void test("a scope receipt for an edited merge: " + variant, (t) => {
    const fx = capFixture(t, { max_rounds: 2 });
    const { rows, base, edit } = editedReadme(fx);
    fx.git("checkout", "-q", "feat");
    fx.git("merge", "-q", "--no-edit", base);
    writeFileSync(fx.repo + "/upstream", "mine\n");
    fx.git("commit", "-qa", "--amend", "--no-edit");
    const receipt = {
      event: "implementation",
      ref,
      repo: "demo",
      role: "implementer",
      model: "alpha",
      base,
      head: fx.git("rev-parse", "HEAD"),
    };
    edit("upstream", "new content\n");
    if (variant === "other base") receipt.base = fx.base;
    if (variant === "other item") receipt.ref = "github.com/org/demo#8";
    if (variant === "reviewer") receipt.role = "reviewer";
    rows.push(receipt);
    const pattern =
      variant === "matching" ? "dispatch the selected reviewer" : "run orch.py scope --repo";
    fx.parity(rows, 3, pattern, base);
  });

void test("conflicting authors of a merged range are reported as Python does", (t) => {
  const fx = capFixture(t, { max_rounds: 2 });
  const { rows, base } = editedReadme(fx);
  fx.git("checkout", "-q", "feat");
  fx.git("merge", "-q", "--no-edit", base);
  const head = fx.git("rev-parse", "HEAD");
  for (const model of ["alpha", "beta"])
    rows.push({
      event: "implementation",
      ref,
      repo: "demo",
      role: "implementer",
      model,
      base,
      head,
    });
  fx.parity(rows, 3, "reconcile conflicting scope author receipts", base);
});
