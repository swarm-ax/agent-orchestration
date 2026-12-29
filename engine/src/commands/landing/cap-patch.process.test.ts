// What a cap update may read, fetch and answer after its range moves (#3497).
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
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

// The probe cannot judge a mode change. In a blobless clone where the replay does not match
// the target tree (so cap-patch would have to fetch blobs for `git diff`), defer before any fetch.
for (const broken of ["fetched", "offline", "order"])
  void test("a changed patch that only the replay finds: " + broken, (t) => {
    const fx = capFixture(t, { max_rounds: 2 });
    const { rows, base } = editedReadme(fx, 0o755);
    fx.commit("later.ts");
    const objects = blobless(fx, broken === "fetched");
    if (broken === "order") fx.git("config", "diff.orderFile", fx.repo + "/missing-order");
    const before = objects();
    const { actual } = fx.native(rows, base);
    assert.deepEqual(actual, { status: "defer", reason: "cap replay requires lazy fetch" });
    assert.deepEqual(objects(), before);
    const { reason, py } = fx.compare(rows, base);
    assert.equal(reason, "cap replay requires lazy fetch");
    const pattern = broken === "fetched" ? "(later.ts)" : "--close-and-redesign";
    assert.equal(py.exitCode, 3, py.stdout + py.stderr);
    assert.ok(py.stdout.includes(pattern), py.stdout);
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
    if (partial) {
      const before = objects();
      const { actual } = fx.native(rows, base);
      assert.deepEqual(actual, { status: "defer", reason: "cap automatic merge" });
      assert.deepEqual(objects(), before);
      const { reason, py } = fx.compare(rows, base);
      assert.equal(reason, "cap automatic merge");
      assert.equal(py.exitCode, 3, py.stdout + py.stderr);
      assert.ok(py.stdout.includes(pattern), py.stdout);
      return;
    }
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

/** Both sides edit README.md, and Git's configured merge decides whether the patch is preserved. */
function sharedReadme(fx: ReturnType<typeof capFixture>, config: string) {
  if (config === "driver") {
    fx.git("config", "merge.mine.driver", `touch ${fx.repo}/ran; git merge-file --union %A %O %B`);
    fx.git("config", "merge.default", "mine");
  } else if (config !== "") fx.git("config", "merge.default", config);
  const { rows, edit } = editedReadme(fx);
  const reviewed = String(rows[0]?.head);
  fx.git("checkout", "-q", "--detach", fx.base);
  const base = edit("README.md", "theirs\n");
  try {
    fx.git("cherry-pick", fx.base + ".." + reviewed);
  } catch {
    writeFileSync(fx.repo + "/README.md", "resolved\n");
    fx.git("commit", "-qam", "resolve");
  }
  rmSync(fx.repo + "/ran", { force: true });
  return { rows, base, edit };
}

// The probe finds another patch where both sides changed one file. Only Git's merge can confirm
// it, so nothing new is read: Python decides, as before.
for (const config of ["", "union", "binary", "driver"])
  for (const extra of [false, true])
    void test(`an unproven change reads no patch: ${config || "default"} ${String(extra)}`, (t) => {
      const fx = capFixture(t, { max_rounds: 2 });
      const { rows, base, edit } = sharedReadme(fx, config);
      if (extra) edit("later.ts", "later\n");
      const { actual } = fx.native(rows, base);
      assert.deepEqual(actual, { status: "defer", reason: "cap patch range" });
      assert.equal(existsSync(fx.repo + "/ran"), false);
    });

/** A later review of the updated range, and an author that the catalog does not know. */
function selectUpdate(fx: ReturnType<typeof capFixture>, rows: Row[], base: string) {
  const head = fx.git("rev-parse", "HEAD");
  const reviewer = { role: "reviewer", provider: "local", model: "beta", effort: "high" };
  const range = { repo: "demo", ref, base, head };
  const rung = "local:beta@high";
  const catalog = fx.ledger + ".yaml";
  writeFileSync(
    catalog,
    "models:\n  - id: alpha\n    family: first\n    provider: local\n  - id: beta\n    family: second\n    provider: local\n",
  );
  fx.args.push("--catalog", catalog);
  rows.push(
    { ...range, ...reviewer, event: "select-receipt", rung, run_id: "s" },
    { ...range, ...reviewer, event: "select", requested: rung, worker_run: "update", run_id: "s" },
    {
      ...fx.first,
      ...range,
      ...reviewer,
      cap_decision: "land",
      run_id: "update",
      full_rebase: true,
      implementer: "alpha",
    },
    { ...range, event: "self-review", model: "é" },
  );
}

void test("an author outside the catalog defers before the replay", (t) => {
  const fx = capFixture(t, { max_rounds: 2 });
  const { rows, base } = sharedReadme(fx, "union");
  selectUpdate(fx, rows, base);
  const { actual } = fx.native(rows, base);
  assert.deepEqual(actual, { status: "defer", reason: "cap patch range" });
});

void test("an unused merge driver does not block a clean automatic merge", (t) => {
  const fx = capFixture(t, { max_rounds: 2 });
  const { rows, base } = editedReadme(fx);
  fx.git("checkout", "-q", "feat");
  fx.git("merge", "-q", "--no-edit", base);
  fx.git("config", "merge.mine.driver", "false");
  fx.parity(rows, 3, "dispatch the selected reviewer", base);
});

void test("a selected review of a new merge keeps the merge proof with Python", (t) => {
  const fx = capFixture(t, { max_rounds: 2 });
  const { rows, base } = editedReadme(fx);
  fx.git("checkout", "-q", "feat");
  fx.git("merge", "-q", "--no-edit", base);
  selectUpdate(fx, rows, base);
  assert.throws(
    () => fx.native(rows, base),
    (e) => String(e).includes("cap automatic merge"),
  );
});

void test("an unused merge driver does not cause a post-replay defer on a changed patch", (t) => {
  const fx = capFixture(t, { max_rounds: 2 });
  const { rows, base } = editedReadme(fx, 0o755);
  fx.commit("later.ts");
  fx.git("config", "merge.mine.driver", "false");
  fx.parity(rows, 3, "the PR patch changed after the cap (later.ts)", base);
});

void test("a merge driver does not matter on the reviewed base", (t) => {
  const fx = capFixture(t, { max_rounds: 2 });
  fx.git("config", "merge.mine.driver", "false");
  const rows = landed(fx);
  writeFileSync(fx.repo + "/café.txt", "x\n");
  fx.git("add", "-A");
  fx.git("commit", "-qm", "menu");
  fx.parity(rows, 3, "the PR patch changed after the cap");
});

void test("F1: missing promisor blob exclusive to historical base defers before replay with 0 fetches", (t) => {
  const fx = capFixture(t, { max_rounds: 2 });
  const { rows, base } = editedReadme(fx, 0o755);
  const newHead = fx.commit("later.ts");
  fx.git("checkout", "-q", "--detach", fx.base);
  writeFileSync(fx.repo + "/old-only", "exclusive-to-historical-base\n");
  fx.git("add", "old-only");
  fx.git("commit", "-qm", "old-only");
  const histBase = fx.git("rev-parse", "HEAD");
  for (const row of rows) row.base = histBase;
  fx.git("checkout", "-q", "--detach", newHead);
  fx.git("config", "merge.unused.driver", "false");
  const fsmonLog = fx.ledger + ".fsmon.log";
  const fsmon = fx.ledger + ".fsmon.sh";
  writeFileSync(fsmon, `#!/bin/sh\necho hit >> '${fsmonLog}'\nexit 1\n`, { mode: 0o755 });
  fx.git("config", "core.fsmonitor", fsmon);
  const remote = fx.ledger.replace("ledger.jsonl", "f1-remote.git");
  execFileSync("git", ["clone", "-q", "--bare", fx.repo, remote], { env: fx.env });
  for (const key of ["uploadpack.allowFilter", "uploadpack.allowAnySHA1InWant"])
    execFileSync("git", ["-C", remote, "config", key, "true"], { env: fx.env });
  const blob = fx.git("rev-parse", `${histBase}:old-only`);
  const loose = "/.git/objects/" + blob.slice(0, 2) + "/" + blob.slice(2);
  renameSync(fx.repo + loose, fx.ledger + ".old-only.blob");
  fx.git("config", "core.repositoryformatversion", "1");
  fx.git("config", "extensions.partialClone", "lazy");
  fx.git("config", "remote.lazy.url", "file://" + remote);
  fx.git("config", "remote.lazy.promisor", "true");
  fx.git("config", "remote.lazy.partialclonefilter", "blob:none");
  const trace = fx.ledger + ".trace2.jsonl";
  Object.assign(fx.env, { GIT_TRACE2_EVENT: trace });
  const { actual } = fx.native(rows, base);
  const events = existsSync(trace)
    ? readFileSync(trace, "utf8")
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as { event?: string; name?: string; argv?: string[] })
    : [];
  const fetches = events.filter(
    (e) =>
      (e.event === "cmd_name" && e.name === "fetch") ||
      (e.event === "child_start" && e.argv?.includes("fetch") === true),
  );
  const mergeTrees = events.filter((e) => e.event === "cmd_name" && e.name === "merge-tree");
  assert.equal(fetches.length, 0, `unexpected fetch events: ${JSON.stringify(fetches)}`);
  assert.equal(existsSync(fsmonLog), false, "core.fsmonitor executed");
  assert.equal(mergeTrees.length, 0, "merge-tree ran before deferring");
  assert.deepEqual(actual, { status: "defer", reason: "cap patch diff" });
});
