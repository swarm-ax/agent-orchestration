import { close, ledger, NO_CORE, pick, row, rub } from "./builders.process.test.ts";
import { args, c, checkout, d, fin, runCases, rx, sel, type Case } from "./harness.process.test.ts";

// `log --ref` given as a number (`#N`, `N`, `pr-N`) against the real orch.py: the same exit code,
// stdout, stderr and ledger bytes. A `d` case defers and writes nothing.
const UNVERIFIED = (item: string): Record<string, unknown> => ({
  version: 1,
  kind: "unverified",
  item_kind: "unknown",
  item_id: item,
  claim: "",
});
const EXTERNAL = {
  version: 1,
  kind: "local",
  namespace: "r",
  local_id: "pr-12",
  external: "unverified",
};
const NUMBERS = ["#12", "12", "007", "#007", "pr-12", "PR-12"];
const at = (name: string): string[] => ["--ref", name];
const revert = (name: string): string[] => [
  "log",
  "--event",
  "revert",
  "--ref",
  name,
  "--repo",
  "r",
  "--now",
  "2026-01-01T00:00:00+00:00",
];

const cases: Case[] = [
  ...NUMBERS.flatMap((name) => [
    c(`select ${name}`, [sel({}, ...at(name))]),
    c(`select then complete ${name}`, [sel({}, ...at(name)), fin({ ...NO_CORE }, ...at(name))]),
    c(`complete ${name} without a select`, [fin({}, ...at(name))]),
    c(`friction ${name}`, [rub({ ref: name })]),
    c(`revert ${name}`, [revert(name)]),
  ]),
  c("select #12 stamps an unverified identity", [sel({}, ...at("#12"))], {
    has: rx`"ref":"#12","role":"reviewer","service_tier":"default","quota_multiplier":1,"ref_identity":\{"version":1,"kind":"unverified","item_kind":"unknown","item_id":"12","claim":""\},"host_id"`,
  }),
  c("select pr-12 stamps a local identity marked unverified", [sel({}, ...at("pr-12"))], {
    has: rx`"ref_identity":\{"version":1,"kind":"local","namespace":"r","local_id":"pr-12","external":"unverified"\},"host_id"`,
  }),
  c("select #12 by an implementer in a checkout", [args({}, ...at("#12"))], { setup: checkout }),
  c("select #12 with --ref= glued", [sel({}, "--ref=#12")]),
  c("one item spelled two ways is two refs", [sel({}, ...at("#12")), fin({}, ...at("12"))], {
    has: rx`"ref":"12","select_missing":true`,
  }),
  c("revert with its commits and a note", [
    [...revert("#12"), "--pr-head", "ABC1234", "--note", "A short note"],
  ]),
  c(
    "complete #12 copies the identity its select stored",
    [fin({ ...NO_CORE }, ...at("#12"))],
    ledger(row({ ref: "#12", ref_identity: UNVERIFIED("12") })),
  ),
  c("complete #12 whose select stored no identity", [fin({ ...NO_CORE }, ...at("#12"))], {
    ...ledger(row({ ref: "#12" })),
    has: rx`"item_id":"","claim":""\},"role"`,
  }),
  c(
    "complete pr-12 whose select stored no identity",
    [fin({ ...NO_CORE }, ...at("pr-12"))],
    ledger(row({ ref: "pr-12" })),
  ),
  c(
    "complete pr-12 copies the identity its select stored",
    [fin({ ...NO_CORE }, ...at("pr-12"))],
    ledger(row({ ref: "pr-12", ref_identity: EXTERNAL })),
  ),
  c("complete item-1 is unchanged", [pick(), close()]),
  // defer: a stored identity that is not the one this ref would get
  ...[
    { version: 1, kind: "local", namespace: "r", local_id: "#12" },
    UNVERIFIED("13"),
    { version: 1, kind: "pr", authority: "github.com", repo_path: "o/r", item_id: "12" },
    null,
  ].map((identity) =>
    d(
      `complete #12 after a select with identity ${JSON.stringify(identity)}`,
      [fin({ ...NO_CORE }, ...at("#12"))],
      ledger(row({ ref: "#12", ref_identity: identity })),
    ),
  ),
  // defer: spellings that take the claim rules, a later slice
  ...["o/r#12", "github.com/o/r#12", "pr-012", "pr-0", "pr_12", "pr#12", "##12", "# 12"].flatMap(
    (name) => [
      d(`select ${name}`, [sel({}, ...at(name))]),
      (name.includes("o/r") ? c : d)(`friction ${name}`, [rub({ ref: name })]),
      (name.includes("o/r") ? c : d)(`revert ${name}`, [revert(name)]),
    ],
  ),
  d("select a number too long for a ref", [sel({}, ...at("1".repeat(65)))]),
];

await runCases(cases);
