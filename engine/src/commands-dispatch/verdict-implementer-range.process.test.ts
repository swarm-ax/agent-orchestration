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
const cases: Case[] = [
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
    name: "at the review cap defers",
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
