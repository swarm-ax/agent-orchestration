import { writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

import {
  flags,
  lines,
  receipt,
  ref,
  round,
  rounds,
  runCases,
  type Case,
} from "./verdict-harness.process.test.ts";

const base = "a".repeat(40);
const head = "b".repeat(40);
const imp = (over: Record<string, unknown> = {}) => receipt({ role: "implementer", ...over });
const args = (over: Record<string, string | null> = {}) => [
  ...flags({ "--base": base, "--head": head, "--repo-dir": ".", ...over }),
  "--final-review",
];
const cap = { event: "review-cap", repo: "r", ref, decision: "final-review" };
const observed = args({
  "--harness": "codex",
  "--provider": null,
  "--model": null,
  "--effort": null,
  "--service-tier": null,
  "--observed": "observed.json",
});
const cases: Case[] = [
  {
    name: "range refusal precedes checking a different observed turn",
    ledger: lines(imp()),
    args: observed,
    prepare({ work }) {
      writeFileSync(join(work, "observed.json"), JSON.stringify({ run: "another-turn" }));
    },
  },
  {
    name: "range refusal precedes opening a missing observation",
    ledger: lines(imp()),
    args: observed,
  },
  {
    name: "matching reviewer receipt defers a conflicting observation",
    ledger: lines(receipt({ base, head }), {
      ...cap,
      base,
      head,
      ts: "2026-03-02T10:00:00+00:00",
    }),
    args: observed,
    defers: true,
    refused: true,
    prepare({ work }) {
      writeFileSync(join(work, "observed.json"), JSON.stringify({ run: "another-turn" }));
    },
  },
  {
    name: "unavailable range on a rangeless implementer receipt",
    ledger: lines(imp()),
    args: args(),
  },
  {
    name: "unavailable range without a worker turn",
    ledger: lines(imp()),
    args: args({ "--worker-run": null, "--harness": "t3" }),
  },
  {
    name: "unavailable range with one ordinary round",
    ledger: lines(imp(), round({ provider: "claude" })),
    args: args(),
  },
  {
    name: "ranged implementer receipt defers",
    ledger: lines(imp({ base, head })),
    args: args(),
    defers: true,
    refused: true,
  },
  { name: "cap decision defers", ledger: lines(imp(), cap), args: args(), defers: true },
  {
    name: "at a cap of one round the range refusal still comes first",
    policy: 'Review-options: {"max_rounds": 1}',
    ledger: lines(imp(), round({ provider: "claude" })),
    args: args(),
  },
  {
    name: "at the review cap with contradictory rounds defers",
    ledger: lines(imp(), ...rounds(3)),
    args: args(),
    defers: true,
    refused: true,
  },
  {
    name: "cross-family history defers",
    ledger: lines(imp(), round({ provider: "other" })),
    args: args(),
    defers: true,
    refused: true,
  },
  {
    name: "post-cap history defers",
    ledger: lines(imp(), round({ cap_decision: "land" })),
    args: args(),
    defers: true,
    refused: true,
  },
  {
    name: "contradictory rounds defer",
    ledger: lines(imp(), ...rounds(2)),
    args: args(),
    defers: true,
    refused: true,
  },
  {
    name: "identity correction defers",
    ledger: lines(imp(), { event: "identity-correction", repo: "r", ref }),
    args: args(),
    defers: true,
    refused: true,
  },
  {
    name: "unknown round family defers",
    ledger: lines(imp(), round()),
    args: args(),
    defers: true,
    refused: true,
  },
  {
    name: "abbreviated commit requires range resolution",
    ledger: lines(imp()),
    args: args({ "--base": "HEAD" }),
    defers: true,
    refused: true,
    prepare(repo) {
      repo.commit("file", "test");
    },
  },
];

void test("implementer final-review range against orch.py", () => runCases(cases));

const knownArgs = args();
const boundArgs = args();
const correctedArgs = args();
const setupRange =
  (values: string[]) => (repo: import("./verdict-harness.process.test.ts").Checkout) => {
    repo.commit("base", "base");
    const knownBase = repo.git("rev-parse", "HEAD");
    repo.commit("head", "head");
    values[values.indexOf("--base") + 1] = knownBase;
    values[values.indexOf("--head") + 1] = repo.git("rev-parse", "HEAD");
  };
void test("known implementer range against orch.py", () =>
  runCases([
    {
      name: "known ancestor range refuses before binding",
      ledger: lines(imp()),
      args: knownArgs,
      prepare: setupRange(knownArgs),
    },
    {
      name: "known range with bound receipt defers",
      ledger: lines(imp(), { ...imp(), event: "select", worker_run: "run-1", exact_run: true }),
      args: boundArgs,
      prepare: setupRange(boundArgs),
      defers: true,
    },
    {
      name: "known range with correction defers",
      ledger: lines(imp(), { event: "identity-correction", repo: "r", ref }),
      args: correctedArgs,
      prepare: setupRange(correctedArgs),
      defers: true,
    },
  ]));
