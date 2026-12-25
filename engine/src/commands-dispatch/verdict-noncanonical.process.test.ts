import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

import { cleanRef } from "../projection/clean-ref.ts";
import {
  flags,
  identity,
  lines,
  NOW,
  receipt,
  ref,
  round,
  rounds,
  runCases,
  type Case,
  type Checkout,
  type Fields,
} from "./verdict-harness.process.test.ts";

function pull({ commit, git }: Checkout): { base: string; head: string } {
  commit("note.txt", "x");
  git("update-ref", "refs/remotes/origin/main", "HEAD");
  git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
  const base = git("rev-parse", "HEAD");
  commit("note.txt", "y");
  return { base, head: git("rev-parse", "HEAD") };
}

function shasOf(): { base: string; head: string } {
  const folder = mkdtempSync("/tmp/dispatch-noncanon-");
  const env = {
    PATH: process.env.PATH,
    HOME: folder,
    GIT_AUTHOR_DATE: NOW,
    GIT_COMMITTER_DATE: NOW,
  };
  const git = (...args: string[]): string => {
    const author = ["-c", "user.name=t", "-c", "user.email=t@example.com"];
    return spawnSync("git", ["-C", folder, ...author, ...args], {
      env,
      encoding: "utf8",
    }).stdout.trim();
  };
  git("init", "-q");
  const commit = (file: string, text: string): void => {
    writeFileSync(join(folder, file), text);
    git("add", file);
    git("commit", "-qm", "policy", "--allow-empty");
  };
  try {
    return pull({ work: folder, git, commit });
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}

const range = shasOf();
const { base, head } = range;

const cap = (over: Fields = {}): Fields => ({
  event: "review-cap",
  repo: "r",
  ref: cleanRef(ref),
  decision: "final-review",
  ts: "2026-03-02T10:00:00+00:00",
  base,
  head,
  cycle: "c".repeat(32),
  ref_identity: identity,
  host_id: "h",
  skill_version: "1.0.0",
  idempotency_key: "1".repeat(32),
  ...over,
});

const other = (label: string, over: Fields = {}): Fields => ({
  event: "select",
  ts: "2026-03-01T10:00:00+00:00",
  repo: "r",
  ref: label,
  run_id: "other-1",
  role: "reviewer",
  ref_identity: identity,
  ...over,
});

const issue12: Fields = {
  version: 1,
  authority: "github.com",
  repo_path: "o/r",
  kind: "issue",
  item_id: "12",
  proof: { fetch: "github.com/o/r", route: "issues" },
};

const unv12: Fields = {
  version: 1,
  kind: "unverified",
  item_kind: "unknown",
  item_id: "12",
  claim: "",
};

const finalArgs = (over: Record<string, string | null> = {}): string[] => [
  ...flags({ "--base": base, "--head": head, ...over }),
  "--final-review",
];

const finalBase = (spec: Case): Case => ({
  prepare: (repo) => void pull(repo),
  args: finalArgs(),
  ...spec,
});

const finalReceipt = (over: Fields = {}): Fields =>
  receipt({ ...range, review_families: ["claude"], ...over });

const deferredNonCanonLabels = [
  "github.com@o/r#12",
  " github.com/o/r#12",
  "github.com/o/r#12 ",
  " github.com/o/r#12 ",
  " github.com-o-r#12",
  "github.com-o-r#12 ",
  "HTTPS://github.com/o/r/pull/12",
  "GITHUB.COM/O/R#12",
  "GitHub.com/O/R#12",
  "GITHUB.COM-O-R#12",
];

const handledOwnLabels = [
  "github.com-o-r#12",
  "github.com/o/r#12",
  "github.com-o-r-pull-12",
  "https-github.com-o-r-pull-12",
  "https:-github.com-o-r-pull-12",
  "https://github.com/o/r/pull/12",
  "https://GITHUB.COM/O/R/PULL/12",
  "https://github.com/O/R/pull/12",
  "https://github.com/o/r/PULL/12",
  "HTTPS-GITHUB.COM-O-R-PULL-12",
];

const flattenedLocalRefs = [
  "https-github.com-o-r-pull-12",
  "github.com-o-r-pull-12",
  "HTTPS-GITHUB.COM-O-R-PULL-12",
  "foo-issues-12",
  "foo-pulls-12",
  "foo-pull-requests-12",
  "foo-merge_requests-12",
];

const cases: Case[] = [
  ...deferredNonCanonLabels.flatMap((label): Case[] => [
    finalBase({
      name: `final-review defers on non-canonical select row ${JSON.stringify(label)}`,
      ledger: lines(finalReceipt(), ...rounds(3), cap(), other(label)),
      defers: true,
    }),
    finalBase({
      name: `final-review defers on non-canonical review-round ${JSON.stringify(label)}`,
      ledger: lines(finalReceipt(), ...rounds(3).map((row) => ({ ...row, ref: label })), cap()),
      defers: true,
    }),
    finalBase({
      name: `final-review defers on non-canonical review-cap ${JSON.stringify(label)}`,
      ledger: lines(finalReceipt(), ...rounds(3), cap({ ref: label })),
      defers: true,
    }),
  ]),
  ...handledOwnLabels.map((label): Case =>
    finalBase({
      name: `final-review matches Python on own select row ${JSON.stringify(label)}`,
      ledger: lines(finalReceipt(), ...rounds(3), cap(), other(label)),
    }),
  ),
  finalBase({
    name: "final-review matches Python when rounds use slash ref and cap uses cleaned ref",
    ledger: lines(
      finalReceipt(),
      ...rounds(3).map((row) => ({ ...row, ref })),
      cap({ ref: cleanRef(ref) }),
    ),
  }),
  finalBase({
    name: "final-review matches Python when rounds use cleaned ref and cap uses slash ref",
    ledger: lines(finalReceipt(), ...rounds(3), cap({ ref })),
  }),
  finalBase({
    name: "final-review defers on non-canonical issue row with uppercase scheme",
    ledger: lines(
      finalReceipt(),
      ...rounds(3),
      cap(),
      other("HTTPS://github.com/o/r/issues/12", { ref_identity: issue12 }),
    ),
    defers: true,
  }),
  finalBase({
    name: "final-review defers on non-canonical issue row with @ transport marker",
    ledger: lines(
      finalReceipt(),
      ...rounds(3),
      cap(),
      other("github.com@o/r#12", { ref_identity: issue12 }),
    ),
    defers: true,
  }),
  finalBase({
    name: "final-review matches Python on flattened issue row",
    ledger: lines(
      finalReceipt(),
      ...rounds(3),
      cap(),
      other("https-github.com-o-r-issues-12", { ref_identity: issue12 }),
    ),
  }),
  finalBase({
    name: "final-review defers on non-canonical local row with spaces",
    args: finalArgs({ "--ref": "item-7" }),
    ledger: lines(
      finalReceipt({
        ref: "item-7",
        ref_identity: { version: 1, kind: "local", namespace: "r", local_id: "item-7" },
      }),
      ...rounds(3).map((row) => ({
        ...row,
        ref: "item-7",
        ref_identity: { version: 1, kind: "local", namespace: "r", local_id: "item-7" },
      })),
      cap({
        ref: "item-7",
        ref_identity: { version: 1, kind: "local", namespace: "r", local_id: "item-7" },
      }),
      other(" item-7 ", {
        ref_identity: { version: 1, kind: "local", namespace: "r", local_id: "item-7" },
      }),
    ),
    defers: true,
  }),
  ...flattenedLocalRefs.flatMap((label): Case[] => {
    const locId: Fields = { version: 1, kind: "local", namespace: "r", local_id: label };
    return [
      {
        name: `ordinary dispatch-check defers on flattened local CLI ref ${label}`,
        ledger: lines(receipt({ ref: label, ref_identity: locId })),
        args: flags({ "--ref": label }),
        defers: true,
        refused: true,
      },
      finalBase({
        name: `final-review defers on flattened local CLI ref ${label}`,
        ledger: lines(
          finalReceipt({ ref: label, ref_identity: locId }),
          ...rounds(3).map((row) => ({ ...row, ref: label, ref_identity: locId })),
          cap({ ref: label, ref_identity: locId }),
        ),
        args: finalArgs({ "--ref": label }),
        defers: true,
        refused: true,
      }),
    ];
  }),
  {
    name: "ordinary dispatch-check defers on active receipt with unverified ref_identity",
    ledger: lines(receipt({ ref_identity: unv12 })),
    defers: true,
    refused: true,
  },
  finalBase({
    name: "final-review defers on active receipt with unverified ref_identity",
    ledger: lines(finalReceipt({ ref_identity: unv12 }), ...rounds(3), cap()),
    defers: true,
    refused: true,
  }),
  finalBase({
    name: "final-review defers on CLI --ref with @ transport marker",
    ledger: lines(finalReceipt(), ...rounds(3), cap()),
    args: finalArgs({ "--ref": "github.com@o/r#12" }),
    defers: true,
  }),
  finalBase({
    name: "final-review defers on CLI --ref with surrounding spaces",
    ledger: lines(finalReceipt(), ...rounds(3), cap()),
    args: finalArgs({ "--ref": " github.com/o/r#12 " }),
    defers: true,
  }),
  finalBase({
    name: "final-review defers on CLI --ref with upper-case host",
    ledger: lines(finalReceipt(), ...rounds(3), cap()),
    args: finalArgs({ "--ref": "GITHUB.COM/O/R#12" }),
    defers: true,
  }),
  finalBase({
    name: "final-review defers on receipt with non-canonical ref spelling",
    ledger: lines(finalReceipt({ ref: "github.com@o/r#12" }), ...rounds(3), cap()),
    defers: true,
  }),
  finalBase({
    name: "final-review defers on non-canonical review-round with canonical round",
    ledger: lines(
      finalReceipt(),
      round({ ref: cleanRef(ref), run_id: "run-00", round: 1, outcome: "findings" }),
      round({ ref: "github.com@o/r#12", run_id: "run-10", round: 2, outcome: "findings" }),
      round({ ref: cleanRef(ref), run_id: "run-20", round: 3, outcome: "findings" }),
      cap(),
    ),
    defers: true,
  }),
];

void test("dispatch-check non-canonical own labels against orch.py", () => runCases(cases));
