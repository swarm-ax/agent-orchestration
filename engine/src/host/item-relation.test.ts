import assert from "node:assert/strict";
import test from "node:test";

import { pythonRegex } from "../parity/regex.ts";
import {
  isCleanPlainLocal,
  isPlainLegacyRow,
  numbered,
  rowRelation,
  type LegacyRowPolicy,
} from "./item-relation.ts";

const STRICT_LOCAL = pythonRegex(String.raw`^[A-Za-z][A-Za-z0-9_-]*\Z`);

const SCOPE_POLICY: LegacyRowPolicy = {
  events: new Set(["select", "complete"]),
  reflessEvents: new Set(["select", "complete"]),
  allowSameRepo: true,
  allowOtherRepo: true,
  validLocalRef: isCleanPlainLocal,
  strictLegacyFields: true,
};

const DISPATCH_HISTORY_POLICY: LegacyRowPolicy = {
  events: new Set(["select", "complete", "retro"]),
  reflessEvents: new Set(["retro"]),
  allowSameRepo: true,
  allowOtherRepo: false,
  repo: "widget",
  validLocalRef: (label) => STRICT_LOCAL.test(label),
  allowLocalIdentity: true,
  treatUndefinedRefAsAbsent: true,
};

const FOREIGN_ONLY_POLICY: LegacyRowPolicy = {
  events: new Set(["select", "complete"]),
  reflessEvents: new Set(),
  allowSameRepo: false,
  allowOtherRepo: true,
  repo: "widget",
  validLocalRef: isCleanPlainLocal,
};

await test("explicit repo-scope parameter distinguishes scope, dispatch ambiguousHistory, and foreign-only checks", () => {
  const sameRepo = { event: "select", repo: "widget", ref: "docs-12" };
  const otherRepo = { event: "select", repo: "other", ref: "docs-12" };
  assert.equal(isPlainLegacyRow(sameRepo, SCOPE_POLICY), true);
  assert.equal(isPlainLegacyRow(otherRepo, SCOPE_POLICY), true);
  assert.equal(isPlainLegacyRow(sameRepo, DISPATCH_HISTORY_POLICY), true);
  assert.equal(isPlainLegacyRow(otherRepo, DISPATCH_HISTORY_POLICY), false);
  assert.equal(isPlainLegacyRow(sameRepo, FOREIGN_ONLY_POLICY), false);
  assert.equal(isPlainLegacyRow(otherRepo, FOREIGN_ONLY_POLICY), true);
});

await test("explicit reflessEvents parameter keeps retro for dispatch-check and select/complete for scope", () => {
  const reflessSelect = { event: "select", repo: "widget" };
  const reflessRetro = { event: "retro", repo: "widget" };
  const nullRefSelect = { event: "select", repo: "widget", ref: null };
  assert.equal(isPlainLegacyRow(reflessSelect, SCOPE_POLICY), true);
  assert.equal(isPlainLegacyRow(reflessSelect, DISPATCH_HISTORY_POLICY), false);
  assert.equal(isPlainLegacyRow(reflessRetro, SCOPE_POLICY), false);
  assert.equal(isPlainLegacyRow(reflessRetro, DISPATCH_HISTORY_POLICY), true);
  assert.equal(isPlainLegacyRow(nullRefSelect, SCOPE_POLICY), false);
  assert.equal(isPlainLegacyRow(nullRefSelect, DISPATCH_HISTORY_POLICY), false);
});

await test("strict legacy metadata accepts string store keys and rejects malformed or blocking fields", () => {
  const withStoreMeta = {
    event: "select",
    repo: "widget",
    idempotency_key: "0".repeat(32),
    host_id: "fixture",
    skill_version: "0.152.7",
  };
  assert.equal(isPlainLegacyRow(withStoreMeta, SCOPE_POLICY), true);
  assert.equal(isPlainLegacyRow({ ...withStoreMeta, ref: "docs-cleanup" }, SCOPE_POLICY), true);
  assert.equal(isPlainLegacyRow({ ...withStoreMeta, host_id: 42 }, SCOPE_POLICY), false);
  assert.equal(isPlainLegacyRow({ ...withStoreMeta, findings: 2 }, SCOPE_POLICY), true);
  assert.equal(isPlainLegacyRow({ ...withStoreMeta, findings: ["blocking"] }, SCOPE_POLICY), false);
  assert.equal(isPlainLegacyRow({ ...withStoreMeta, ref_shadow: [] }, SCOPE_POLICY), false);
});

await test("rowRelation separates advised elsewhere rows so dispatch-check and scope apply their own oracle rule", () => {
  const matcher = {
    names: numbered("12"),
    elsewhere: (row: Record<string, unknown>) => (row.repo === "other" ? true : undefined),
    legacy: SCOPE_POLICY,
  };
  assert.equal(
    rowRelation({ event: "select", repo: "other", ref: "#12" }, matcher),
    "elsewhere-advised",
  );
  assert.equal(
    rowRelation({ event: "implementation", repo: "other", ref: "#12" }, matcher),
    "elsewhere-advised",
  );
  assert.equal(
    rowRelation({ event: "select", repo: "widget", ref: "docs-12" }, matcher),
    "legacy-unrelated",
  );
  assert.equal(rowRelation({ event: "select", repo: "widget", ref: "#99" }, matcher), "unrelated");
  assert.equal(rowRelation({ event: "select", repo: "widget", ref: "%2312" }, matcher), "related");
});
