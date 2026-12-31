import { cleanRef } from "../projection/clean-ref.ts";
import {
  lines,
  receipt,
  ref,
  round,
  runCases,
  type Case,
  type Fields,
} from "./verdict-harness.process.test.ts";

const handedOff = { _AO_HANDED_OFF: "1" };
const imp = (over: Fields = {}): Fields => receipt({ role: "implementer", ...over });
const localId = (local: string, repo = "r"): Fields => ({
  version: 1,
  kind: "local",
  namespace: repo,
  local_id: local,
});
const unverifiedId = (itemId: string, claim = ""): Fields => ({
  version: 1,
  kind: "unverified",
  item_kind: "unknown",
  item_id: itemId,
  claim,
});
const issueId = (repoPath = "o/r", itemId = "12"): Fields => ({
  version: 1,
  authority: "github.com",
  repo_path: repoPath,
  kind: "issue",
  item_id: itemId,
  proof: { fetch: `github.com/${repoPath}`, route: "issues" },
});
const prId = (repoPath: string, itemId: string, proof?: Fields): Fields => ({
  version: 1,
  authority: "github.com",
  repo_path: repoPath,
  kind: "pr",
  item_id: itemId,
  proof: proof ?? { fetch: `github.com/${repoPath}` },
});
const entry = (event: string, over: Fields = {}): Fields => ({
  event,
  ts: "2026-03-01T11:00:00+00:00",
  repo: "r",
  ref: cleanRef(ref),
  run_id: "other-1",
  role: "reviewer",
  ...over,
});

const handledCases: Case[] = [
  {
    name: "same-repo local rows containing PR number beside reviewer receipt",
    ledger: lines(
      receipt(),
      entry("select-receipt", { ref: "12-fix", ref_identity: localId("12-fix") }),
      entry("select", { ref: "12-fix", ref_identity: localId("12-fix") }),
      entry("dispatch-check", { ref: "12-fix", ref_identity: localId("12-fix") }),
      ...["a", "b", "c"].map((k) =>
        round({ ref: "12-fix", run_id: `loc-${k}`, ref_identity: localId("12-fix") }),
      ),
    ),
    env: handedOff,
  },
  {
    name: "same-repo local rows containing PR number beside implementer receipt",
    ledger: lines(
      imp(),
      entry("select-receipt", {
        ref: "12-step",
        role: "implementer",
        ref_identity: localId("12-step"),
      }),
      entry("select", { ref: "12-step", role: "implementer", ref_identity: localId("12-step") }),
      entry("dispatch-check", { ref: "12-step", ref_identity: localId("12-step") }),
    ),
    env: handedOff,
  },
  {
    name: "other-repo local rows including review-round",
    ledger: lines(
      receipt(),
      entry("select-receipt", {
        repo: "other",
        ref: "slice-12",
        ref_identity: localId("slice-12", "other"),
      }),
      round({ repo: "other", ref: "slice-12", ref_identity: localId("slice-12", "other") }),
    ),
    env: handedOff,
  },
  {
    name: "same-repo unverified suffixed rows with non-matching item_id",
    ledger: lines(
      imp(),
      entry("complete", {
        ref: "12-step",
        role: "implementer",
        ref_identity: unverifiedId("12-step", "plan"),
      }),
      entry("select-receipt", {
        ref: "12-step",
        role: "implementer",
        ref_identity: unverifiedId("12-step", "plan"),
      }),
      entry("select", {
        ref: "12-step",
        role: "implementer",
        ref_identity: unverifiedId("12-step", "plan"),
      }),
      entry("dispatch-check", {
        ref: "12-step",
        ref_identity: unverifiedId("12-step", "plan"),
      }),
    ),
    env: handedOff,
  },
  {
    name: "other-repo unverified non-round rows produce no advisory",
    ledger: lines(
      receipt(),
      entry("select-receipt", {
        repo: "other",
        ref: "#12",
        ref_identity: unverifiedId("12", ""),
      }),
      entry("select", {
        repo: "other",
        ref: "other#12",
        ref_identity: unverifiedId("12", "other"),
      }),
      entry("dispatch-check", {
        repo: "other",
        ref: "#12",
        ref_identity: unverifiedId("12", ""),
      }),
    ),
    env: handedOff,
  },
  {
    name: "other-repo unverified review-round prints cap advisory",
    ledger: lines(
      receipt(),
      round({ repo: "other", ref: "#12", ref_identity: unverifiedId("12", "") }),
    ),
    env: handedOff,
  },
  {
    name: "other-repo legacy plain-local, gh-slash, and gh-cleaned rows",
    ledger: lines(
      receipt(),
      round({ repo: "other", ref: "slice-12", ref_identity: undefined }),
      entry("implementation", {
        repo: "other",
        ref: "slice-12",
        role: "implementer",
        base: "1".repeat(40),
        head: "2".repeat(40),
      }),
      round({ repo: "other", ref: "github.com/other-org/other#12", ref_identity: undefined }),
      entry("implementation", {
        repo: "other",
        ref: "github.com/other-org/other#12",
        role: "implementer",
        base: "1".repeat(40),
        head: "2".repeat(40),
      }),
      entry("select-receipt", { repo: "other", ref: "github.com-other-org-other#12" }),
      entry("select", { repo: "other", ref: "github.com-other-org-other#12" }),
      entry("dispatch-check", { repo: "other", ref: "github.com-other-org-other#12" }),
    ),
    env: handedOff,
    // An implementation beside a review round may be a local plan's.
    defers: true,
  },
  {
    name: "other-repo legacy gh-cleaned review-round prints cap advisory",
    ledger: lines(
      receipt(),
      round({ repo: "other", ref: "github.com-other-org-other#12", ref_identity: undefined }),
    ),
    env: handedOff,
  },
  {
    name: "same-repo forge identity for another item_id whose ref contains number",
    ledger: lines(
      imp(),
      entry("select-receipt", {
        ref: "branch-12#99",
        role: "implementer",
        ref_identity: prId("o/r", "99"),
      }),
      entry("complete", {
        ref: "branch-12#99",
        role: "implementer",
        ref_identity: prId("o/r", "99"),
      }),
      round({ ref: "branch-12#99", ref_identity: prId("o/r", "99") }),
    ),
    env: handedOff,
  },
  {
    name: "other-repo forge identity for another repo_path under same number",
    ledger: lines(
      receipt(),
      round({
        repo: "other",
        ref: "github.com/other-org/other#12",
        ref_identity: prId("other-org/other", "12"),
      }),
    ),
    env: handedOff,
  },
  {
    name: "same-repo issue-route rows for the same github PR beside implementer receipt",
    ledger: lines(
      imp(),
      entry("select-receipt", {
        ref: "https-github.com-o-r-issues-12",
        role: "implementer",
        ref_identity: issueId(),
      }),
      entry("select", {
        ref: "https-github.com-o-r-issues-12",
        role: "implementer",
        ref_identity: issueId(),
      }),
      entry("dispatch-check", {
        ref: "https-github.com-o-r-issues-12",
        ref_identity: issueId(),
      }),
      entry("complete", {
        ref: "https://github.com/o/r/pull/12",
        role: "implementer",
        ref_identity: prId("o/r", "12", { fetch: "github.com/o/r", route: "pull" }),
      }),
      entry("implementation", {
        ref: "github.com/o/r#12",
        role: "implementer",
        ref_identity: prId("o/r", "12", { adapter: "github", target: "github.com/o/r#12" }),
      }),
    ),
    env: handedOff,
  },
  {
    name: "same-repo review-round with reordered ref_identity keys",
    ledger: lines(
      receipt(),
      round({
        ref: cleanRef(ref),
        ref_identity: {
          proof: { fetch: "github.com/o/r" },
          item_id: "12",
          kind: "pr",
          repo_path: "o/r",
          authority: "github.com",
          version: 1,
        },
      }),
    ),
    env: handedOff,
  },
  {
    name: "other-repo local PR-12 with external unverified prints cap advisory on round",
    ledger: lines(
      receipt(),
      entry("select-receipt", {
        repo: "other",
        ref: "PR-12",
        ref_identity: { ...localId("PR-12", "other"), external: "unverified" },
      }),
      round({
        repo: "other",
        ref: "PR-12",
        ref_identity: { ...localId("PR-12", "other"), external: "unverified" },
      }),
    ),
    env: handedOff,
  },
  {
    name: "other-repo local PR-12 select-receipt alone produces no advisory",
    ledger: lines(
      receipt(),
      entry("select-receipt", {
        repo: "other",
        ref: "PR-12",
        ref_identity: { ...localId("PR-12", "other"), external: "unverified" },
      }),
    ),
    env: handedOff,
  },
  {
    name: "other-repo legacy flattened URL rows produce no advisory",
    ledger: lines(
      receipt(),
      round({
        repo: "other",
        ref: "https:-github.com-other-org-other-pull-12",
        ref_identity: undefined,
      }),
      entry("select-receipt", {
        repo: "other",
        ref: "https:-github.com-other-org-other-pull-12",
      }),
      entry("implementation", {
        repo: "other",
        ref: "https:-github.com-other-org-other-pull-12",
        role: "implementer",
        base: "1".repeat(40),
        head: "2".repeat(40),
      }),
    ),
    env: handedOff,
    // An implementation beside a review round may be a local plan's.
    defers: true,
  },
  {
    name: "same-repo forge identity for another item_id with non-matching hash fragment",
    ledger: lines(
      imp(),
      entry("select-receipt", {
        ref: "github.com-o-r-pull-99#issuecomment-12",
        role: "implementer",
        ref_identity: prId("o/r", "99"),
      }),
      entry("complete", {
        ref: "github.com-o-r-pull-99#issuecomment-12",
        role: "implementer",
        ref_identity: prId("o/r", "99"),
      }),
    ),
    env: handedOff,
  },
  {
    name: "same-repo plain unverified select-receipt under same number with zero rounds",
    ledger: lines(
      imp(),
      entry("select-receipt", {
        ref: "#12",
        role: "implementer",
        ref_identity: unverifiedId("12", ""),
      }),
    ),
    env: handedOff,
  },
  ...[
    "12",
    "pr-12",
    "r#12",
    "https:-github.com-o-r-pull-12",
    "https:-github.com-o-r-pull-12-files",
  ].map((label): Case => ({
    name: `same-repo plain unverified select-receipt labelled ${label}`,
    ledger: lines(
      imp(),
      entry("select-receipt", {
        ref: label,
        role: "implementer",
        ref_identity: unverifiedId("12", ""),
      }),
    ),
    env: handedOff,
  })),
  {
    name: "same-repo suffixed PR select-receipt row is ignored as Python does",
    ledger: lines(
      receipt(),
      entry("select-receipt", {
        ref: "github.com-o-r#12-ab1c",
        ref_identity: prId("o/r", "12-ab1c"),
      }),
    ),
    env: handedOff,
  },
  ...["12-" + "a".repeat(60), "12-" + "a".repeat(43)].map((itemId): Case => {
    const label = `github.com-o-r#${itemId}`.slice(0, 64);
    return {
      name: `same-repo ${label.length}-character suffixed PR slice label is ignored as Python does`,
      ledger: lines(
        receipt(),
        entry("select-receipt", { ref: label, ref_identity: prId("o/r", itemId) }),
      ),
      env: handedOff,
    };
  }),
];

await runCases(handledCases);
