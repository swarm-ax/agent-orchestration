// Reviews that `--ref` without `--target` leaves to Python. Each decision precedes the reviews lock,
// so the call creates no lock, no replay objects and no ledger row (#617 C1-B5c).
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { test } from "node:test";

import { findings, ref } from "./full-range-fixture.process.test.ts";
import { cleanRow } from "./node-compositor-fixture.test.ts";
import { reviewOnly } from "./review-only-ranges-fixture.test.ts";

void test("a stale review of another base", (t) => {
  const fx = reviewOnly(t);
  fx.git("checkout", "-q", "--detach", fx.base);
  const base = fx.commit("upstream");
  fx.git("cherry-pick", fx.head);
  fx.commit("more");
  fx.defers([fx.first], "prior reviewed base", { base });
});

void test("a rebase that resolved a conflict", (t) => {
  const fx = reviewOnly(t, { chain_automatic_merges: false });
  const edit = (body: string) => {
    writeFileSync(fx.repo + "/shared.txt", body);
    fx.git("add", "shared.txt");
    fx.git("commit", "-qm", "edit");
    return fx.git("rev-parse", "HEAD");
  };
  const old = edit("one\n");
  const reviewed = edit("feature\n");
  fx.git("checkout", "-q", "--detach", old);
  const base = edit("upstream\n");
  edit("upstream feature\n");
  fx.defers([cleanRow(ref, old, reviewed, "one")], "prior reviewed base", { base });
});

void test("a review recorded on a tag object", (t) => {
  const fx = reviewOnly(t);
  fx.git("tag", "-am", "annotated", "old", fx.base);
  const base = fx.git("rev-parse", "old");
  const wide = cleanRow(ref, fx.base, fx.head, "two");
  fx.defers([{ ...fx.first, base }, wide], "non-commit review object");
});

void test("a review of a commit that this checkout lacks", (t) => {
  const fx = reviewOnly(t);
  const wide = cleanRow(ref, fx.base, fx.head, "two");
  fx.defers([{ ...fx.first, head: "1".repeat(40) }, wide], "non-commit review object");
});

void test("a delta from a commit that this checkout lacks", (t) => {
  const fx = reviewOnly(t);
  const delta = { ...fx.first, run_id: "two", delta_from: "1".repeat(40) };
  fx.defers([delta], "non-commit delta object");
});

// Python walks the deltas of one base. A finding of another base can still reach the landing.
for (const [name, extra, code] of [
  ["that is a delta", { delta_from: "head" }, 0],
  ["that resolves findings", { resolves: ["one"] }, 0],
  ["whose findings the range contains", findings, undefined],
] as const)
  void test("a delta beside a review of another base " + name, (t) => {
    const fx = reviewOnly(t);
    const head = fx.commit("more");
    const delta = { ...fx.first, head, run_id: "two", delta_from: fx.head };
    const inner = { ...cleanRow(ref, fx.head, head, "three"), ...extra };
    if ("delta_from" in extra) Object.assign(inner, { delta_from: fx.head });
    if (code === undefined) fx.defers([fx.first, delta, inner], "cross-base delta");
    else fx.parity([fx.first, delta, inner], code, "");
  });

void test("a cross-range row without a run or with an unreadable shape", (t) => {
  const fx = reviewOnly(t);
  fx.commit("more");
  fx.defers([{ ...fx.first, run_id: "" }], "cross-range");
  fx.defers([{ ...fx.first, head: "abc" }], "cross-range");
});

void test("a flattened review of another range", (t) => {
  const fx = reviewOnly(t);
  fx.commit("more");
  const row = { ...fx.first, ref: "github.com-org-demo#7" };
  fx.defers([row, fx.first], "flattened review-only forge ref");
});

void test("a capped review with a verdict other than land on an earlier head", (t) => {
  const fx = reviewOnly(t);
  const head = fx.commit("fix");
  const verdict = { ...fx.first, ...findings, cap_decision: "close-and-redesign" };
  fx.defers([verdict, cleanRow(ref, fx.base, head, "two")], "cap decision");
});

void test("a supplied base that is not the merge base", (t) => {
  const fx = reviewOnly(t);
  fx.git("checkout", "-q", "--detach", fx.base);
  const base = fx.commit("upstream");
  fx.defers([fx.first], "local review base", { base, head: fx.head });
});

// Python compares a blocking review with each range in both directions.
void test("a blocking review that is the automatic merge of the delta source", (t) => {
  const fx = reviewOnly(t);
  const edit = (file: string, body: string) => {
    writeFileSync(fx.repo + "/" + file, body);
    fx.git("add", file);
    fx.git("commit", "-qm", "edit " + file);
    return fx.git("rev-parse", "HEAD");
  };
  const base = edit("shared.txt", "base\n");
  const old = edit("shared.txt", "one\n");
  const source = edit("shared.txt", "two\n");
  const head = edit("head.txt", "head\n");
  fx.git("checkout", "-q", "--detach", old);
  const upstream = edit("upstream.txt", "upstream\n");
  fx.git("checkout", "-q", "--detach", source);
  fx.git("merge", "-q", "--no-ff", upstream, "-m", "merge");
  const merged = fx.git("rev-parse", "HEAD");
  const rows = [
    cleanRow(ref, base, source, "one"),
    { ...cleanRow(ref, upstream, merged, "other"), ...findings },
    { ...cleanRow(ref, base, head, "two"), delta_from: source },
  ];
  fx.defers(rows, "cross-base delta", { base, head });
  const { py } = fx.run(rows, base);
  assert.equal(py.exitCode, 3, py.stdout + py.stderr);
  assert.ok(py.stdout.includes("review findings: other"), py.stdout);
});

// The pre-lock probe merges with Myers; ORT under the lock keeps this patch.
void test("a blocking review that only ORT finds preserved in the delta source", (t) => {
  const fx = reviewOnly(t, { chain_automatic_merges: false });
  const edit = (chars: string) => {
    writeFileSync(fx.repo + "/shared.txt", chars.split("").join("\n") + "\n");
    fx.git("add", "shared.txt");
    fx.git("commit", "-qm", "edit");
    return fx.git("rev-parse", "HEAD");
  };
  const base = edit("ceecadbcbcdccec");
  const source = edit("ceecadbcbadcdcbec");
  const head = fx.commit("head");
  fx.git("checkout", "-q", "--detach", base);
  const upstream = edit("eceeacaddbcbcdcbec");
  const next = edit("eceeacaddbcbadcdcbec");
  const rows = [
    cleanRow(ref, base, source, "one"),
    { ...cleanRow(ref, upstream, next, "other"), ...findings },
    { ...cleanRow(ref, base, head, "two"), delta_from: source },
  ];
  fx.defers(rows, "cross-base delta", { base, head });
  const { py } = fx.run(rows, base);
  assert.equal(py.exitCode, 3, py.stdout + py.stderr);
  assert.ok(py.stdout.includes("review findings: other"), py.stdout);
});

// Both sides add the path, so the probe conflicts without a content merge; ORT renormalizes.
void test("a blocking review preserved only after ORT renormalizes both additions", (t) => {
  const fx = reviewOnly(t, { chain_automatic_merges: false });
  fx.git("config", "merge.renormalize", "true");
  const add = (files: Record<string, string>) => {
    for (const [name, text] of Object.entries(files)) writeFileSync(fx.repo + "/" + name, text);
    fx.git("add", ...Object.keys(files));
    fx.git("commit", "-qm", "add");
    return fx.git("rev-parse", "HEAD");
  };
  const base = fx.git("rev-parse", "HEAD");
  const source = add({ "shared.txt": "same\r\n", "feature.txt": "feature\n" });
  const head = fx.commit("head");
  fx.git("checkout", "-q", "--detach", base);
  const upstream = add({ ".gitattributes": "shared.txt text eol=lf\n", "shared.txt": "same\n" });
  const next = add({ "feature.txt": "feature\n" });
  const rows = [
    cleanRow(ref, base, source, "one"),
    { ...cleanRow(ref, upstream, next, "other"), ...findings },
    { ...cleanRow(ref, base, head, "two"), delta_from: source },
  ];
  fx.defers(rows, "cross-base delta", { base, head });
  const { py } = fx.run(rows, base);
  assert.equal(py.exitCode, 3, py.stdout + py.stderr);
  assert.ok(py.stdout.includes("review findings: other"), py.stdout);
});
