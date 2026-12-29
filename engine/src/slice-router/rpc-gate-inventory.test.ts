import assert from "node:assert/strict";
import { test } from "node:test";

import * as specs from "../commands/shared/namespace-specs.ts";

// Generated snapshot of the four namespaces, including aliases. Classify additions before updating.
const snapshot = {
  "dispatch-check": {
    other: [
      "--full",
      "--base",
      "--head",
      "--final-review",
      "--repo-name",
      "--ref",
      "--harness",
      "--resumed",
      "--worker-run",
      "--expected",
      "--pay-per-use-approved",
      "--role",
      "--complexity",
      "--risk",
      "--provider",
      "--model",
      "--effort",
      "--service-tier",
      "--executed-model",
      "--idempotency-key",
    ],
    path: ["--assets", "--catalog", "--repo-dir", "--ledger"],
    clock: ["--now"],
    scalarProbe: ["--selection"],
    fileOrStdin: ["--observed"],
  },
  "land-check": {
    other: [
      "--full",
      "--plan",
      "--repo-name",
      "--ref",
      "--risk",
      "--base",
      "--head",
      "--target",
      "--plan-ref",
      "--operation",
      "--wait-checks",
      "--retry-removed",
      "--queue-confirmation",
      "--status",
      "--merge-method",
      "--clear-followup",
      "--entry",
      "--idempotency-key",
    ],
    path: [
      "--assets",
      "--catalog",
      "--repo",
      "--repo-dir",
      "--attestation",
      "--forge-state",
      "--write-receipt",
      "--receipt",
      "--ledger",
    ],
    clock: ["--now"],
    atFile: ["--available"],
    executable: ["--adapter"],
  },
  "review-round": {
    other: [
      "--full",
      "--repo",
      "--repo-name",
      "--ref",
      "--run-id",
      "--result",
      "--finding-class",
      "--adjudicate",
      "--self",
      "--brief",
      "--cap",
      "--close-and-redesign",
      "--base",
      "--head",
      "--delta-from",
      "--rebase-from",
      "--merge-from",
      "--resolves",
      "--dirty",
      "--reviewer",
      "--implementer",
      "--land",
      "--target",
      "--risk",
      "--wait-checks",
      "--merge-method",
      "--idempotency-key",
    ],
    path: [
      "--assets",
      "--catalog",
      "--repo-dir",
      "--forge-state",
      "--from-report",
      "--attestation",
      "--ledger",
    ],
    clock: ["--now"],
    atFile: ["--available"],
    scalarProbe: ["--selection", "--evidence", "--report"],
    textMode: ["--text-only"],
    executable: ["--adapter"],
  },
  select: {
    other: [
      "--full",
      "--surface-rule",
      "--base",
      "--head",
      "--final-review",
      "--run-id",
      "--rubric",
      "--repo",
      "--role",
      "--complexity",
      "--risk",
      "--coordination",
      "--override",
      "--reason",
      "--ui",
      "--prefer-family",
      "--fallback",
      "--below-tier",
      "--ref",
      "--fail-on-low",
      "--implementer",
      "--phase",
      "--current",
      "--exclude-provider",
      "--idempotency-key",
    ],
    path: ["--assets", "--catalog", "--repo-dir", "--plan", "--plans-dir", "--ledger", "--paths"],
    clock: ["--now"],
    atFile: ["--available"],
  },
};
export const cases = Object.values(specs).flatMap((spec) => {
  const command = spec.command;
  if (command === "scope") return [];
  const groups = Object.entries(snapshot[command]);
  const flags = spec.actions.flatMap((a) =>
    a.flags.map((flag) => ({
      flag,
      kind: groups.find(([, names]) => names.includes(flag))?.[0],
      path: a.path === true,
    })),
  );
  void test(command + " flags have a closed classification", () => {
    assert.deepEqual(flags.map((f) => f.flag).sort(), groups.flatMap(([, names]) => names).sort());
    for (const { flag, kind, path } of flags) {
      assert.notEqual(kind, undefined, flag);
      assert.equal(kind === "path", path, flag);
    }
  });
  return [{ command, flags: flags.filter((f) => f.kind !== "other").map((f) => f.flag) }];
});
