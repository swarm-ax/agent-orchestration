import assert from "node:assert/strict";
import test from "node:test";

import { parseAssets } from "../../core/assets.ts";
import type { Policy } from "../../core/policy.ts";
import type { AssetsView } from "../../host/types.ts";
import type { Plan, Row } from "./board-plans.ts";
import { childHealth } from "./child-health.ts";

function makeAssets(yaml: string): AssetsView {
  const loaded = parseAssets(yaml, "assets.yaml");
  assert.equal(loaded.ok, true);
  return { raw: loaded.assets } as unknown as AssetsView;
}

function makePolicy(supervision?: string): Policy {
  return {
    found: supervision !== undefined,
    fields: new Map(supervision === undefined ? [] : [["Supervision", supervision]]),
    warnings: [],
    errors: [],
    invalidFields: new Set(),
    typed: false,
  };
}

function makeRow(state: string, threads: string[]): Row {
  return {
    id: "a-1",
    item: "item",
    state,
    ref: "",
    decision: null,
    after: [],
    updated: "",
    needs: false,
    problem: "",
    group: state === "done" ? "done" : "in-progress",
    readiness: "ready",
    blockers: [],
    threads,
    decisions: "",
    asked: "",
    rejected: "",
    decisionsCol: false,
    askedCol: false,
    harnesses: {},
  };
}

function makePlan(
  slug: string,
  owner: string | null,
  rows: Row[] = [],
  reportsTo: string | null = null,
): Plan {
  return {
    slug,
    span: true,
    closed: false,
    rows,
    owner,
    hasRepo: false,
    repo: null,
    reportsTo,
    mtime: 0,
    holds: [],
    paused: false,
    held: new Set(),
  };
}

const deferWith =
  (reason: string) =>
  (err: unknown): boolean =>
    err instanceof Error && err.message === reason;

void test("childHealth respects off settings and ignores an invalid Supervision policy", () => {
  const plans = [makePlan("parent", "owner-1"), makePlan("child", "child-1", [], "owner-1")];
  assert.deepEqual(
    childHealth(plans, "owner-1", {
      assets: makeAssets("preferences:\n  supervision:\n    child_health: off\n"),
    }),
    { lines: [], action: null },
  );
  assert.deepEqual(
    childHealth(plans, "owner-1", { policy: makePolicy('{"child_health": "off"}') }),
    { lines: [], action: null },
  );
  assert.throws(
    () =>
      childHealth(plans, "owner-1", {
        assets: makeAssets("preferences:\n  supervision:\n    child_health: off\n"),
        policy: makePolicy('{"child_health": {"window_hours": 12}}'),
      }),
    deferWith("child health needs its ledger"),
  );
  // Python drops a `Supervision` value that is no object, so health stays on.
  assert.throws(
    () => childHealth(plans, "owner-1", { policy: makePolicy("not-json") }),
    deferWith("child health needs its ledger"),
  );
});

void test("childHealth discovers header and open delegated children, ignoring done and hecho", () => {
  const doneOnly = [
    makePlan("parent", "owner-1", [
      makeRow("done", ["child-done"]),
      makeRow("Hecho!", ["child-hecho"]),
    ]),
    makePlan("done-child", "child-done"),
    makePlan("hecho-child", "child-hecho"),
    makePlan("unrelated", "owner-2"),
  ];
  assert.deepEqual(childHealth(doneOnly, "owner-1"), { lines: [], action: null });
  assert.deepEqual(childHealth(doneOnly, undefined), { lines: [], action: null });

  const openDelegated = [
    makePlan("parent", "owner-1", [makeRow("in progress", ["child-delegated"])]),
    makePlan("by-delegation", "child-delegated"),
  ];
  assert.throws(
    () => childHealth(openDelegated, "owner-1"),
    deferWith("child health needs its ledger"),
  );
});
