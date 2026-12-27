import assert from "node:assert/strict";
import { test } from "node:test";

import { cleanRef } from "../../projection/clean-ref.ts";
import { Defer } from "../review/report-text.ts";
import { entryCheck } from "./entry-p9b1.ts";
import type { LandingPolicy } from "./entry.ts";
import { PyFloat } from "./forge/entry.ts";

export const target = "github.com/org/demo#7";
const prefix = "github.com/org/demo";
type Row = Record<string, unknown>;
function pick(ref: string, item = ref.split("#")[1], path = "org/demo") {
  const proof = { fetch: "github.com/" + path };
  const id = { version: 1, kind: "pr", authority: "github.com", repo_path: path, item_id: item };
  return { repo: "demo", event: "select-receipt", ref, ref_identity: { ...id, proof } };
}
const long = "7-" + "a".repeat(60);
const raw = prefix + "#7-ab1c";
const short = pick("github.com-org-demo#7-ab1c");
const cut = (s: string) => pick(String(cleanRef(s + "#" + long)), long);
const other = pick(prefix + "#99");
const foreign = pick("github.com/org/other#7", "7", "org/other");
const routes = ["pull", "pulls", "pull-requests", "merge_requests", "issues", "PULL"];
const fields = [
  "pin",
  "pinned",
  "disputed_authorship",
  "author_conflict",
  "cap_decision",
  "amendment_of",
  "amends",
  "parent_digest",
  "parent_row_id",
  "parent_conflict",
];
export const accepted: Row[] = [
  short,
  ...["https://", "a@", "a?", "/", "./", "~/"].map((start) => pick(start + raw)),
  ...["github.com/issues/r#7-x", "org-pull-7#7-x", "C:\\demo#7-x", "other#7-x".padEnd(64, "x")].map(
    (ref) => pick(ref),
  ),
  pick(raw, "7-x"),
  pick(raw, "7-ab1c", "org/other"),
  { ...short, ref_identity: { ...short.ref_identity, claim: "other" } },
  { ...short, ref_identity: { ...short.ref_identity, proof: { fetch: "github.com/org/other" } } },
  { ...short, ref_identity: undefined },
  ...fields.slice(0, 5).map((key) => ({ ...short, [key]: "yes" })),
  ...["review-round", "review-cap"].map((event) => ({ ...short, event, run_id: "rev" })),
  { ...other, ref_shadow: {} },
  pick("github.com/Org/Demo#99"),
  pick("github.com-Org-Demo#99"),
  ...[
    "select",
    "select-floor",
    "dispatch-check",
    "implementation",
    "select-receipt",
    "complete",
    "review-round",
  ].map((event) => ({
    ...other,
    event,
    ref: "https:-github.com-org-demo-pull-99",
    ref_identity: { ...other.ref_identity, proof: { ...other.ref_identity.proof, route: "pull" } },
  })),
  { ...other, event: "review-cap", ref_shadow: {}, cap_decision: "land" },
  { ...other, event: "review-round", ref_shadow: {}, run_id: "rev" },
  ...fields.slice(0, 5).map((key) => ({ ...other, [key]: "yes" })),
  ...["review-round", "review-cap"].map((event) => ({ ...other, event, run_id: "rev" })),
  ...["select", "complete"].flatMap((event) =>
    [raw, "org/demo#7-ab1c", prefix + "#" + long].map((ref) => ({
      ...pick(ref),
      event,
      ref_shadow: { source: "history" },
    })),
  ),
  ...[prefix, "org/demo", "demo"].map(cut),
  pick(raw.padEnd(64, "x")),
  pick("github.com/org/issues#7-x"),
  { event: "select", repo: "demo", ref: "task-abc" },
  { ...pick("github.com/org/other#99", "99", "org/other"), repo: "other" },
  ...["dispatch-check", "select-floor", "select-receipt", "select", "escalate", "complete"].map(
    (event) => ({ ...pick("github.com-org-demo#99"), event }),
  ),
  ...["implementation", "complete"].map((event) => ({ ...other, event })),
];
export const rejected: Row[] = [
  ...routes.flatMap((route) =>
    ["7-ab1c", long].map((id) => pick("org/demo/" + route + "/7#" + id)),
  ),
  ...[
    "github.com-org-demo#7-",
    prefix + "#7-",
    prefix + "#7---",
    prefix + "#7" + "-".repeat(55),
    " " + prefix + "#7-",
    "org%3ddemo#7-x",
    " " + raw,
    raw + " ",
    "démo#7-x",
    prefix + "#007",
  ].map((ref) => pick(ref)),
  ...fields.slice(5).flatMap((field) => [short, other].map((r) => ({ ...r, [field]: "yes" }))),
  ...[short, other].map((r) => ({ ...r, event: "identity-correction" })),
  ...["#7", "PR-7", "github.com-org-demo#7", "https://github.com/org/demo/pull/7"].map((ref) => ({
    ...other,
    ref,
    event: "review-round",
    run_id: "rev",
    ref_shadow: {},
  })),
  foreign,
  { ...foreign, repo: "other" },
  { ...other, linked_issues: [target] },
  { ...short, ref_identity: { ...short.ref_identity, local_id: "7" } },
];
function check(ref: string = target, extra: Row = {}, a: Row = {}, advice = false) {
  const p = {
    ref,
    repo: "demo",
    fixedRepo: true,
    names: new Set(["demo"]),
    trustedNames: new Set(["demo"]),
    aliases: new Map(),
    approvalAssets: new Map(),
    signal: "none",
    ...extra,
  } as unknown as LandingPolicy;
  return entryCheck({ target: ref, base: "a".repeat(40), ...a }, p, undefined, {}, advice);
}
void test("landing accepts only unrelated history with a closed spelling", () => {
  for (const r of accepted) assert.doesNotThrow(() => check()(r), String(r.ref));
  for (const r of rejected) assert.throws(() => check()(r), Defer, JSON.stringify(r));
});
void test("prefix denial, linked issues and owner labels stay with Python", () => {
  for (const size of [64, 65]) {
    const ref = prefix.padEnd(size - 2, "r") + "#7";
    for (const r of [short, cut(prefix), other]) assert.throws(() => check(ref)(r), Defer);
  }
  assert.throws(() => check(target, {}, { _linked_issues: [other.ref] })(other), Defer);
  assert.throws(
    () => check(target, { legacyItem: { repo: "demo", ref: short.ref } })(short),
    Defer,
  );
  assert.doesNotThrow(() =>
    check(target, { aliases: new Map([["old", "demo"]]) })({ ...short, repo: "old" }),
  );
});
void test("mixed-case GitHub paths retain cut suffixes and reject malformed links", () => {
  const subject = "github.com/Org/Demo#7";
  for (const ref of [
    "github.com/Org/Demo#99",
    "github.com-Org-Demo#99",
    "GITHUB.COM/ORG/DEMO#99",
    "https:-github.com-Org-Demo-pull-99",
  ]) {
    const proof = { fetch: prefix, route: "pull" };
    const ref_identity = { ...other.ref_identity, proof };
    assert.doesNotThrow(() =>
      check(subject)({ ...other, ref, ref_identity, event: "review-round" }),
    );
  }
  assert.doesNotThrow(() => check(subject)(cut("github.com/Org/Demo")));
  assert.throws(() => check(subject, {}, { _linked_issues: ["#9999"] })(other), Defer);
});
void test("legacy advice retains both identity and label witnesses for the target", () => {
  const inspect = check(target, {}, {}, true);
  const row = { event: "review-round", repo: "demo" };
  const { ref_identity } = pick(target);
  assert.throws(() => inspect({ ...row, ref: "other-label", ref_identity }), Defer);
  for (const ref of [
    target.toUpperCase(),
    cleanRef(target),
    "http:-github.com-org-demo-pulls-7",
    "https:-github.com-org-demo-merge_requests-7",
    "#7",
  ]) {
    assert.throws(() => inspect({ ...row, ref }), Defer, String(ref));
  }
});
void test("own cleaned history requires integer version even in read-only preflight", () => {
  const own = pick("github.com-org-demo#7");
  const ref_identity = { ...own.ref_identity, version: new PyFloat(1) };
  for (const event of ["review-cap", "select", "select-floor", "select-receipt"])
    assert.throws(() => check()({ ...own, event, ref_identity }), Defer);
});

void test("entryCheck rejects unmapped legacy evidence in either ledger order", () => {
  const row = {
    event: "review-round",
    repo: "demo",
    base: "a".repeat(40),
    head: "b".repeat(40),
    run_id: "review",
    result: "clean",
    dirty: false,
    evidence: ["diff-ok"],
  };
  const legacy = { ...row, ref: "org-Demo#7", run_id: "legacy" };
  for (const evidence of [{ delta_from: row.base }, { resolves: ["legacy"] }]) {
    const canonical = { ...row, ref: target, ...evidence };
    for (const [first, second] of [
      [legacy, canonical],
      [canonical, legacy],
    ] as const) {
      const inspect = check(target, {}, { head: row.head }, true);
      assert.doesNotThrow(() => inspect(first));
      assert.throws(() => inspect(second), Defer);
    }
  }
});

void test("an inferred repository still rejects a foreign review of the same local ref", () => {
  const inspect = check("task", { fixedRepo: false });
  const review = { event: "review-round", repo: "other", ref: "task" };
  assert.throws(() => inspect(review), Defer);
  assert.doesNotThrow(() => inspect({ ...review, ref: "unrelated" }));
});
