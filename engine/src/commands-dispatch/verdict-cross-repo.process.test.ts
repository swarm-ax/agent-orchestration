import {
  flags,
  lines,
  receipt,
  round,
  rounds,
  runCases,
  type Case,
} from "./verdict-harness.process.test.ts";

// A receipt whose repository is not the checkout's: Python serves it under the receipt's name.
const local = { version: 1, kind: "local", namespace: "r", local_id: "item-7" };
const localReceipt = lines(receipt({ ref: "item-7", ref_identity: local }));
const localArgs = flags({ "--ref": "item-7", "--harness": "t3" });
const url = "https://github.com/o/r/pull/12";
const alias = `version: 1
preferences:
  pay_per_use: never
  approved_emergency: [codex:*]
  ledger:
    repo_aliases:
      old: r
providers:
  - id: claude
    models: [claude-opus-5-5]
`;
/** The checkout of another repository whose remote still proves the pull request. */
const elsewhere = { repoName: "s" };
/** The checkout of another repository with its own remote. */
const foreign = { repoName: "s", remote: "https://github.com/o/s.git" };

const cases: Case[] = [
  { name: "matching local ref", args: localArgs, ledger: localReceipt },
  { name: "cross-repo local ref", args: localArgs, ledger: localReceipt, ...elsewhere },
  { name: "cross-repo local ref, own remote", args: localArgs, ledger: localReceipt, ...foreign },
  { name: "matching pull request ref" },
  { name: "cross-repo pull request ref", ...elsewhere },
  { name: "cross-repo implementer", ledger: lines(receipt({ role: "implementer" })), ...elsewhere },
  {
    name: "cross-repo settings mismatch",
    args: flags({ "--effort": "low" }),
    ...elsewhere,
    defers: true,
  },
  {
    name: "aliased checkout repository",
    args: localArgs,
    ledger: localReceipt,
    repoName: "old",
    files: { "assets.yaml": alias },
  },
  {
    name: "cross-repo rounds under the cap",
    ledger: lines(receipt(), ...rounds(2)),
    ...elsewhere,
  },
  {
    name: "cross-repo ignores the checkout's lower cap",
    ledger: lines(receipt(), ...rounds(1)),
    policy: 'Review-options: {"max_rounds": 1}',
    ...elsewhere,
  },
  {
    name: "cross-repo at the cap",
    ledger: lines(receipt(), ...rounds(3)),
    ...elsewhere,
    defers: true,
    refused: true,
  },
  {
    name: "cross-repo beside the checkout's own round",
    ledger: lines(receipt(), round({ repo: "s", ref: "#12", ref_identity: undefined })),
    ...elsewhere,
    defers: true,
  },
  {
    name: "cross-repo pull request without a proving remote",
    ...foreign,
    strictState: true,
    oracleOnlyCache: "selection",
  },
  {
    name: "cross-repo refusal precedes the settings check",
    args: flags({ "--effort": "low" }),
    ...foreign,
  },
  {
    name: "cross-repo refusal beside a row of the same number",
    ledger: lines(receipt(), ...rounds(1)),
    ...foreign,
    defers: true,
    refused: true,
  },
  ...["https://github.com/O/R.git", "ssh://git@github.com:22/o/r.git"].map((remote): Case => ({
    name: `cross-repo remote Python may still prove: ${remote}`,
    repoName: "s",
    remote,
    defers: true,
  })),
  ...[elsewhere, foreign].map((checkout, at): Case => ({
    name: `local receipt against a pull request, cross repo ${at}`,
    ledger: lines(receipt({ role: "implementer", ref: "item-7", ref_identity: local })),
    ...checkout,
    defers: at === 1,
  })),
  {
    name: "cross-repo final review",
    args: [...flags(), "--final-review"],
    ...elsewhere,
    defers: true,
  },
  {
    name: "cross-repo shorthand receipt",
    ledger: lines(receipt({ exact_shorthand: true, ref: "#12", ref_identity: undefined })),
    args: flags({ "--ref": "#12" }),
    ...elsewhere,
  },
];
await runCases(cases);
