import {
  flags,
  lines,
  receipt,
  round,
  runCases,
  type Case,
} from "./verdict-harness.process.test.ts";

const ref = "item-7";
const local = { version: 1, kind: "local", namespace: "r", local_id: ref };
const args = flags({ "--ref": ref });
const selected = receipt({ ref, ref_identity: local, role: "implementer" });
const legacy = (event: string, extra: Record<string, unknown> = {}) => ({
  event,
  repo: "r",
  ref,
  run_id: "other-1",
  ...extra,
});

const cases: Case[] = [
  {
    name: "legacy local work and review history",
    args,
    ledger: lines(
      selected,
      legacy("select"),
      legacy("dispatch-check"),
      legacy("friction"),
      round({ ref, ref_identity: undefined }),
    ),
  },
  ...[
    { pin: true },
    { amendment_of: "parent" },
    { linked_issues: ["#1"] },
    { ref_shadow: [] },
    { head: "a".repeat(40) },
    { ref_identity: { ...local, local_id: "item-8" } },
  ].map((extra): Case => ({
    name: `legacy local work with ${Object.keys(extra)[0]} defers`,
    args,
    ledger: lines(selected, legacy("select", extra)),
    defers: true,
  })),
  {
    name: "legacy local work beside identity correction defers",
    args,
    ledger: lines(selected, legacy("select"), legacy("identity-correction")),
    defers: true,
  },
  {
    name: "legacy local work with a gate index defers before writing",
    args,
    ledger: lines(selected, legacy("select")),
    files: { "ledger.jsonl.gates.json": "{}" },
    defers: true,
  },
];

await runCases(cases);
