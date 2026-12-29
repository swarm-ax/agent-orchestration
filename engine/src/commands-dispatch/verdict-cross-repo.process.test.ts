import { cleanRef } from "../projection/clean-ref.ts";
import {
  flags,
  identity,
  lines,
  pull,
  receipt,
  ref,
  round,
  rounds,
  runCases,
  shasOf,
  type Case,
} from "./verdict-harness.process.test.ts";

// A receipt whose repository is not the checkout's: Python serves it under the receipt's name.
const local = { version: 1, kind: "local", namespace: "r", local_id: "item-7" };
const localReceipt = lines(receipt({ ref: "item-7", ref_identity: local }));
const localArgs = flags({ "--ref": "item-7", "--harness": "t3" });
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

const suffixed = "github.com/o/r.git#12";
/** A pull request ref spelled with a Git suffix, which Python strips from its claim. */
const suffix = (repoPath: string): Partial<Case> => ({
  args: flags({ "--ref": suffixed }),
  ledger: lines(
    receipt({
      ref: cleanRef(suffixed),
      ref_identity: {
        ...identity,
        repo_path: repoPath,
        proof: { fetch: `github.com/${repoPath}` },
      },
    }),
  ),
});
const range = shasOf();
/** A final review of repository `r` with a reserved slot, in the checkout of `s`. */
const finalReview: Partial<Case> = {
  args: [...flags({ "--base": range.base, "--head": range.head }), "--final-review"],
  ledger: lines(receipt({ ...range, review_families: ["claude"] }), ...rounds(3), {
    event: "review-cap",
    repo: "r",
    ref: cleanRef(ref),
    decision: "final-review",
    ts: "2026-03-02T10:00:00+00:00",
    ...range,
    cycle: "c".repeat(32),
    ref_identity: identity,
    host_id: "h",
    skill_version: "1.0.0",
    idempotency_key: "1".repeat(32),
  }),
  prepare: (repo) => void pull(repo),
};

const cases: Case[] = [
  { name: "matching local ref", args: localArgs, ledger: localReceipt },
  { name: "cross-repo local ref", args: localArgs, ledger: localReceipt, ...elsewhere },
  { name: "cross-repo local ref, own remote", args: localArgs, ledger: localReceipt, ...foreign },
  { name: "matching pull request ref" },
  { name: "cross-repo pull request ref", ...elsewhere },
  { name: "cross-repo implementer", ledger: lines(receipt({ role: "implementer" })), ...elsewhere },
  {
    name: "cross-repo settings mismatch",
    args: flags({ "--effort": "low", "--assets": "../home/assets.yaml" }),
    ...elsewhere,
    oracleExitCode: 3,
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
  },
  {
    name: "cross-repo at the cap ignores the checkout's cap options",
    ledger: lines(receipt(), ...rounds(3)),
    policy: 'Review-options: {"max_rounds": 9, "on_cap": "ask"}',
    ...elsewhere,
  },
  {
    name: "cross-repo at the cap with --repo-dir",
    ledger: lines(receipt(), ...rounds(3)),
    args: flags({ "--repo-dir": "." }),
    policy: 'Review-options: {"on_cap": "ask"}',
    ...elsewhere,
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
  { name: "cross-repo final review", ...finalReview, ...elsewhere, defers: true },
  {
    name: "cross-repo final review with --repo-dir",
    ...finalReview,
    args: [...(finalReview.args ?? []), "--repo-dir", "."],
    ...elsewhere,
    defers: true,
  },
  {
    name: "Git-suffixed ref against a doubly suffixed remote",
    ...suffix("o/r.git"),
    repoName: "s",
    remote: "https://github.com/o/r.git.git",
    defers: true,
    refused: true,
  },
  {
    name: "Git-suffixed ref against the stored identity without it",
    ...suffix("o/r"),
    ...elsewhere,
    defers: true,
  },
  ...["https://github.com/o/r/pull/%31%32", "github.com/o/r#%31%32"].map((localId): Case => ({
    name: `local identity spelling the number percent-encoded: ${localId}`,
    ledger: lines(
      receipt(),
      ...["unrelated", "another", "else"].map((label) =>
        round({
          ref: label,
          ref_identity: { ...local, local_id: localId, external: "unverified" },
        }),
      ),
    ),
    ...foreign,
    defers: true,
    refused: true,
  })),
  ...[" r ", "o/r"].map((repo): Case => ({
    name: `receipt repository not in canonical form ${JSON.stringify(repo)}`,
    ledger: lines(receipt({ repo })),
    ...elsewhere,
    defers: true,
    refused: repo === " r ",
  })),
  {
    name: "local receipt namespace not in canonical form",
    args: localArgs,
    ledger: lines(
      receipt({ repo: "o/r", ref: "item-7", ref_identity: { ...local, namespace: "o/r" } }),
    ),
    ...elsewhere,
    defers: true,
  },
  {
    name: "cross-repo range receipt without a proving remote",
    ledger: lines(receipt(range)),
    ...foreign,
    prepare: (repo) => void pull(repo),
  },
  {
    name: "cross-repo refusal beside rows whose identity holds the number",
    ledger: lines(
      receipt(),
      ...["unrelated", "another", "else"].map((label, at) =>
        round({ ref: label, run_id: `run-${at}0`, round: at + 1, outcome: "findings" }),
      ),
    ),
    ...foreign,
    defers: true,
    refused: true,
  },
  {
    name: "cross-repo shorthand receipt",
    ledger: lines(receipt({ exact_shorthand: true, ref: "#12", ref_identity: undefined })),
    args: flags({ "--ref": "#12" }),
    ...elsewhere,
  },
];
await runCases(cases);
