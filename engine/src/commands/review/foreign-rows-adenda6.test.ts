// Exhaustive Adenda 6 literal-table unit tests for foreign-pr-rows.ts & foreign-rows.ts.
// Synthetic values only; verifies every cited field, RI shape, veto, key reservation, and commit field.
import assert from "node:assert/strict";
import { test } from "node:test";

import {
  crossProjectRequest,
  disjointCrossProject,
  hasForeignVeto,
  type CrossProjectDeps,
} from "./foreign-pr-rows.ts";
import { recordedCommits, sharedCommit } from "./foreign-rows.ts";
import { asPyRow, decodeRow } from "./round-scope.ts";

type PlainRow = Readonly<Record<string, unknown>>;
type Case = readonly [name: string, row: PlainRow, expect: "A" | "D", tied?: boolean];

const [B_EP, A_EP, A_UPSTREAM] = [
  "github.com/org-b/app-two",
  "github.com/org-a/app-one",
  "github.com/org-up/app-one",
];
const [LOCAL_SHA, OTHER_SHA, OTHER_SHA64] = ["a".repeat(40), "1".repeat(40), "2".repeat(64)];
const MIXED_SHA = "AbCdEf0123456789".repeat(2) + "aBcDeF01";

const prId = (over: PlainRow = {}): PlainRow => ({
  version: 1,
  kind: "pr",
  authority: "github.com",
  repo_path: "org-b/app-two",
  item_id: "1403",
  proof: { fetch: B_EP },
  ...over,
});
const issueId = (over: PlainRow = {}): PlainRow => ({
  version: 1,
  kind: "issue",
  authority: "github.com",
  repo_path: "org-b/app-two",
  item_id: "1403",
  proof: { fetch: B_EP, route: "issues" },
  ...over,
});
const localId = (over: PlainRow = {}): PlainRow => ({
  version: 1,
  kind: "local",
  namespace: "app-two",
  local_id: "PR-1403",
  ...over,
});
const unvId = (over: PlainRow = {}): PlainRow => ({
  version: 1,
  kind: "unverified",
  item_kind: "pr",
  item_id: "1403",
  claim: "",
  ...over,
});
const baseRow = (over: PlainRow = {}): PlainRow => ({
  event: "review-round",
  repo: "app-two",
  ref: "#1403",
  ref_identity: prId(),
  base: OTHER_SHA,
  ...over,
});
const absentRow = (ref: string, extra: PlainRow = {}): PlainRow => ({
  event: "review-round",
  repo: "app-two",
  ref,
  ...extra,
});

const deps = (aliases = new Map<string, string>()): CrossProjectDeps => ({
  aliases,
  reqId: () =>
    asPyRow({
      version: 1,
      kind: "pr",
      authority: "github.com",
      repo_path: "org-a/app-one",
      item_id: "1403",
      proof: { fetch: A_EP },
    }),
  fetched: () => new Set([A_EP, A_UPSTREAM]),
  isDisjoint: (other, repo) => {
    if (other === undefined) return false;
    const c = (v: string) => (aliases.get(v) ?? v).toLowerCase();
    return c(other) !== c(repo) && c(other) !== "app-hist";
  },
});

const evalRow = (row: PlainRow, tied: boolean, aliases = new Map<string, string>()) => {
  const d = deps(aliases);
  const req = crossProjectRequest({ raw: `${A_EP}#1403`, repo: "app-one" }, d);
  const py = asPyRow(row);
  return disjointCrossProject(py, { repo: "app-one" }, d, req, tied, decodeRow(py));
};

// Family 1: All 6 ref_identity shapes (valid + invalid branches, 63/64 length, escapes, routes).
const SHAPE_CASES = [
  ["pr fetch #N", baseRow(), "A"],
  [
    "pr fetch+pull",
    baseRow({ ref_identity: prId({ proof: { fetch: B_EP, route: "pull" } }) }),
    "A",
  ],
  [
    "pr fetch+mr",
    baseRow({ ref_identity: prId({ proof: { fetch: B_EP, route: "merge_requests" } }) }),
    "A",
  ],
  [
    "pr adapter github",
    baseRow({ ref_identity: prId({ proof: { adapter: "github", target: `${B_EP}#1403` } }) }),
    "A",
  ],
  [
    "pr route issues",
    baseRow({ ref_identity: prId({ proof: { fetch: B_EP, route: "issues" } }) }),
    "D",
  ],
  ["pr extra RI key", baseRow({ ref_identity: prId({ extra: 1 }) }), "D"],
  [
    "pr extra proof key",
    baseRow({ ref_identity: prId({ proof: { fetch: B_EP, extra: 1 } }) }),
    "D",
  ],
  ["pr version 2", baseRow({ ref_identity: prId({ version: 2 }) }), "D"],
  ["pr mismatched ref", baseRow({ ref: "#9999" }), "D"],
  [
    "pr fetch second remote",
    baseRow({ ref_identity: prId({ repo_path: "org-up/app-one", proof: { fetch: A_UPSTREAM } }) }),
    "D",
  ],
  [
    "pr target of A",
    baseRow({ ref_identity: prId({ proof: { adapter: "github", target: `${A_EP}#1403` } }) }),
    "D",
  ],
  ["issue valid #N", baseRow({ ref_identity: issueId() }), "A"],
  ["issue valid bare N", baseRow({ ref: "1403", ref_identity: issueId() }), "A"],
  ["issue valid host/path#N", baseRow({ ref: `${B_EP}#1403`, ref_identity: issueId() }), "A"],
  [
    "issue valid clean host#N",
    baseRow({ ref: "github.com-org-b-app-two#1403", ref_identity: issueId() }),
    "A",
  ],
  [
    "issue valid URL",
    baseRow({ ref: `https://${B_EP}/issues/1403`, ref_identity: issueId() }),
    "A",
  ],
  ["issue rejects fetch-only", baseRow({ ref_identity: issueId({ proof: { fetch: B_EP } }) }), "D"],
  [
    "issue rejects pull route",
    baseRow({ ref_identity: issueId({ proof: { fetch: B_EP, route: "pull" } }) }),
    "D",
  ],
  [
    "issue rejects adapter",
    baseRow({ ref_identity: issueId({ proof: { adapter: "github", target: `${B_EP}#1403` } }) }),
    "D",
  ],
  ["issue rejects PR-N ref", baseRow({ ref: "PR-1403", ref_identity: issueId() }), "D"],
  [
    "issue rejects pull URL",
    baseRow({ ref: `https://${B_EP}/pull/1403`, ref_identity: issueId() }),
    "D",
  ],
  [
    "issue rejects percent",
    baseRow({ ref: `https://${B_EP}/issues/%31403`, ref_identity: issueId() }),
    "D",
  ],
  [
    "issue rejects query",
    baseRow({ ref: `https://${B_EP}/issues/1403?x=1`, ref_identity: issueId() }),
    "D",
  ],
  ["issue rejects zero id", baseRow({ ref: "#0", ref_identity: issueId({ item_id: "0" }) }), "D"],
  ["local plain PR-N", baseRow({ ref: "PR-1403", ref_identity: localId() }), "A"],
  [
    "local plain 63 chars",
    baseRow({ ref: "f".repeat(63), ref_identity: localId({ local_id: "f".repeat(63) }) }),
    "A",
  ],
  [
    "local plain 64 chars",
    baseRow({ ref: "f".repeat(64), ref_identity: localId({ local_id: "f".repeat(64) }) }),
    "D",
  ],
  ["local plain mismatch ref", baseRow({ ref: "PR-9999", ref_identity: localId() }), "D"],
  [
    "local plain ns != repo",
    baseRow({ ref: "PR-1403", ref_identity: localId({ namespace: "app-three" }) }),
    "D",
  ],
  [
    "local plain ns of A",
    baseRow({ ref: "PR-1403", ref_identity: localId({ namespace: "app-one" }) }),
    "D",
  ],
  ["local plain #N", baseRow({ ref: "#1403", ref_identity: localId({ local_id: "#1403" }) }), "D"],
  [
    "local plain bare N",
    baseRow({ ref: "1403", ref_identity: localId({ local_id: "1403" }) }),
    "D",
  ],
  [
    "local plain PR-#N",
    baseRow({ ref: "PR-#1403", ref_identity: localId({ local_id: "PR-#1403" }) }),
    "D",
  ],
  [
    "local plain path",
    baseRow({ ref: "/tmp/x", ref_identity: localId({ local_id: "/tmp/x" }) }),
    "D",
  ],
  [
    "local plain escape",
    baseRow({ ref: "a%20b", ref_identity: localId({ local_id: "a%20b" }) }),
    "D",
  ],
  [
    "local plain flat route",
    baseRow({ ref: "foo-pull-42", ref_identity: localId({ local_id: "foo-pull-42" }) }),
    "D",
  ],
  ["local plain item", baseRow({ ref: "item", ref_identity: localId({ local_id: "item" }) }), "D"],
  [
    "local plain ext null",
    baseRow({ ref: "PR-1403", ref_identity: localId({ external: null }) }),
    "D",
  ],
  [
    "local ext unverified",
    baseRow({ ref: "PR-1403", ref_identity: localId({ external: "unverified" }) }),
    "A",
  ],
  [
    "local ext bad value",
    baseRow({ ref: "PR-1403", ref_identity: localId({ external: "verified" }) }),
    "D",
  ],
  [
    "local ext ns of A",
    baseRow({
      ref: "PR-1403",
      ref_identity: localId({ namespace: "app-one", external: "unverified" }),
    }),
    "D",
  ],
  [
    "unverified 5-key pr",
    baseRow({ ref: "PR-#1403", ref_identity: unvId({ item_kind: "pr" }) }),
    "A",
  ],
  [
    "unverified 5-key issue",
    baseRow({ ref: "1403", ref_identity: unvId({ item_kind: "issue" }) }),
    "A",
  ],
  [
    "unverified 5-key unknown",
    baseRow({ ref: "#1403", ref_identity: unvId({ item_kind: "unknown" }) }),
    "A",
  ],
  [
    "unverified 4-key no kind",
    baseRow({ ref_identity: { version: 1, kind: "unverified", item_id: "1403", claim: "" } }),
    "D",
  ],
  ["unverified nonempty claim", baseRow({ ref_identity: unvId({ claim: "org-b/app-two" }) }), "D"],
  ["unverified bad item_kind", baseRow({ ref_identity: unvId({ item_kind: "other" }) }), "D"],
  ["absent !tied #N", absentRow("#1403"), "A", false],
  ["absent !tied N", absentRow("1403"), "A", false],
  ["absent !tied PR-N", absentRow("PR-1403"), "A", false],
  ["absent !tied PR-#N", absentRow("PR-#1403"), "A", false],
  ["absent !tied 63 chars", absentRow("k".repeat(63)), "A", false],
  ["absent !tied 64 chars", absentRow("k".repeat(64)), "D", false],
  ["absent !tied URL", absentRow(`https://${B_EP}/pull/1403`), "D", false],
  ["absent G2 host/path#N", absentRow(`${B_EP}#1403`, { base: OTHER_SHA }), "A"],
  ["absent G2 host/path#N of A", absentRow(`${A_EP}#1403`, { base: OTHER_SHA }), "D"],
  [
    "absent G2 len 64 rejects",
    absentRow(`github.com/${"a".repeat(48)}#1403`, { base: OTHER_SHA }),
    "D",
  ],
  [
    "absent G1/G3 clean-host#N",
    absentRow("github.com-org-b-app-two#1403", { base: OTHER_SHA }),
    "A",
  ],
  ["absent G1/G3 len 64 rejects", absentRow("a".repeat(59) + "#1403", { base: OTHER_SHA }), "D"],
  [
    "absent G5 clean-url",
    absentRow("https:-github.com-org-b-app-two-pull-1403", { base: OTHER_SHA }),
    "A",
  ],
  [
    "absent G5 len 64 rejects",
    absentRow("https:-" + "a".repeat(47) + "-pull-1403", { base: OTHER_SHA }),
    "D",
  ],
  ["absent G5 uppercase clean-url", absentRow("HTTPS:-github.com-org-b-app-two-pull-1403"), "A"],
  ["absent !tied owner/repo#N", absentRow("acme/other#1403"), "A", false],
  ["absent tied owner/repo#N", absentRow("acme/other#1403", { base: OTHER_SHA }), "D", true],
  ["absent !tied PR 001", absentRow("PR 001"), "A", false],
  ["absent tied PR 001", absentRow("PR 001", { base: OTHER_SHA }), "D", true],
  [
    "pr !tied item with 001",
    baseRow({ ref: "item", ref_identity: prId({ item_id: "001" }) }),
    "A",
    false,
  ],
  [
    "pr tied item with 001",
    baseRow({ ref: "item", ref_identity: prId({ item_id: "001" }) }),
    "D",
    true,
  ],
  ["absent tied SHA #N", absentRow("#1403", { base: OTHER_SHA }), "D", true],
  ["absent tied SHA PR-#N", absentRow("PR-#1403", { base: OTHER_SHA }), "D", true],
  [
    "G4a unverified claim==repo",
    baseRow({ ref: "github.com-org-b-app-two#1403", ref_identity: unvId({ claim: "app-two" }) }),
    "A",
  ],
  [
    "G4a unverified claim==A",
    baseRow({ ref: "github.com-org-b-app-two#1403", ref_identity: unvId({ claim: "app-one" }) }),
    "D",
  ],
  [
    "G4b unverified qualified claim",
    baseRow({
      ref: "https:-github.com-org-b-app-two-pull-1403-files",
      ref_identity: unvId({ claim: B_EP }),
    }),
    "A",
  ],
  [
    "G4b unverified claim==A upper",
    baseRow({
      ref: "https:-github.com-org-b-app-two-pull-1403",
      ref_identity: unvId({ claim: "GitHub.com/Org-A/App-One" }),
    }),
    "D",
  ],
  [
    "G4c unverified non-clean 3ch",
    baseRow({ ref: "#1403", ref_identity: unvId({ claim: "a/b" }) }),
    "D",
  ],
  ["G6 pr repo_path shorthand", baseRow({ ref: "org-b-app-two#1403" }), "A"],
  ["G6 pr repo_path literal", baseRow({ ref: "org-b/app-two#1403" }), "A"],
  ["G6 pr repo_path mixed case", baseRow({ ref: "Org-B-App-Two#1403" }), "A"],
  ["null ref_identity", absentRow("#1403", { ref_identity: null }), "D", false],
  ["unknown RI kind", baseRow({ ref_identity: { version: 1, kind: "custom", id: "1" } }), "D"],
  ["opaque nested RI", absentRow("#1403", { opaque: prId() }), "D", true],
] as const satisfies readonly Case[];

// Family 2: All extra events, 16 audited root keys, 60+ metadata keys, future scalar/nested keys.
const ALLOWED_EVENTS = (
  "review-round self-review select select-receipt select-floor complete dispatch-check " +
  "review-cap implementation merge-review-chain dispatch dispatch-hold dispatch-exempt escalate " +
  "retro retro-upstream failure filing report friction revert handback-receipt board-nudge " +
  "stalled-tick runtime-evidence future-custom-event"
).split(" ");
const INVALID_EVENTS = ["", "   ", "bad\nevent", "identity-correction", null, 42] as const;
const AUDITED_AND_METADATA_KEYS = (
  "missing component signature candidate escalation request claim issue review_run kind override " +
  "approved target review_base review_head merges lineage_depth cap_v1 fix_origin spend_run " +
  "run_id worker_run role provider model effort result complexity risk ts skill_version host_id " +
  "idempotency_key worker provider_instance harness exact_run exact_shorthand ref_shadow " +
  "_ledger_order _source_digest checkout_head candidate_sha256 candidate_manifest_sha256 " +
  "version_target scope dirty full_rebase patch_id budget_key preserved_from charge_v1 " +
  "is_foreign_clean foreign_clean evidence report report_id report_sha256 finding_classes " +
  "finding_class findings blocking paths items unexecuted resolves implementer family " +
  "author_family relation reviewer selection selection_id selection_run_id cycle cap_cycle " +
  "attempt attempt_key decision cap_decision carb_decision carb_state hygiene_delta " +
  "adjudication_ids adjudications brief_sha surface_rule task_shape quota_reason_mask note " +
  "reason rung candidates score_breakdown rubric pacing provisional emergency service_tier " +
  "hard tail verified requested effective outcome ui mismatch mismatches executed " +
  "executed_model expected observed_run reported metered_approved surface status failure_class " +
  "unflagged review_families usable_review_families future_scalar_meta future_nested_meta"
).split(" ");

// Family 5: All 22 presence vetoes + prefixes + internal keys + identity segment reservations.
const VETO_KEYS_TABLE = (
  "shadow link linked_issues repo_transfers amends correction row_digest rehome_from " +
  "rehomed_from pin pinned disputed_authorship author_conflict obligation obligations " +
  "disappearing_obligation approval authorized_exception invalidates moved_from supersedes " +
  "waiver parent_digest parent_row_id parent_conflict parent_extra amendment_of amendment_extra " +
  "_internal _unknown identity unknown_identity_field foo_identity identity_bar ref_identity_v2"
).split(" ");

const COMMIT_FIELDS = [
  "base",
  "head",
  "old_base",
  "old_head",
  "delta_from",
  "candidate_parent",
] as const;
const NON_COMMIT_SHA_FIELDS = ["review_base", "review_head", "merges", "candidate"] as const;

void test("Family 1: closed ref_identity & proof literal table on tied and untied paths", () => {
  for (const entry of SHAPE_CASES) {
    const [name, row, expect] = entry;
    const explicitTied = entry.length === 4 ? entry[3] : undefined;
    const modes = explicitTied === undefined ? [true, false] : [explicitTied];
    for (const tied of modes) {
      const got = evalRow(row, tied);
      if (expect === "A") assert.ok(got !== undefined, `expected A (tied=${tied}) for ${name}`);
      else assert.equal(got, undefined, `expected D (tied=${tied}) for ${name}`);
    }
  }
});

void test("Family 2: all allowed/invalid events and all audited/future metadata keys", () => {
  for (const event of ALLOWED_EVENTS) {
    for (const tied of [true, false])
      assert.ok(evalRow(baseRow({ event }), tied) !== undefined, `event ${event} (tied=${tied})`);
  }
  for (const event of INVALID_EVENTS) {
    for (const tied of [true, false])
      assert.equal(evalRow(baseRow({ event }), tied), undefined, `invalid event ${String(event)}`);
    assert.equal(hasForeignVeto(asPyRow(baseRow({ event }))), true);
  }
  for (const key of AUDITED_AND_METADATA_KEYS) {
    const val =
      key === "future_nested_meta"
        ? { sha: LOCAL_SHA, num: 1403, nested: prId() }
        : key === "component"
          ? "skill:other"
          : LOCAL_SHA;
    for (const tied of [true, false])
      assert.ok(evalRow(baseRow({ [key]: val }), tied) !== undefined, `key ${key} (tied=${tied})`);
  }
});

void test("Family 3 & 5: every presence veto, key reservation, alias/history repo defers on both paths", () => {
  for (const key of VETO_KEYS_TABLE) {
    for (const tied of [true, false]) {
      const row = baseRow({ [key]: "v" });
      assert.equal(evalRow(row, tied), undefined, `veto ${key} (tied=${tied}) must defer`);
      assert.equal(hasForeignVeto(asPyRow(row)), true, `hasForeignVeto(${key}) must be true`);
    }
  }
  const aliases = new Map([["old-a", "app-one"]]);
  assert.equal(evalRow(baseRow({ repo: "old-a" }), false, aliases), undefined);
  assert.equal(evalRow(baseRow({ repo: "app-hist" }), false), undefined);
});

void test("Family 4: exact 6 commit fields (40/64, mixed case) vs 4 non-commit SHA fields & partial git", () => {
  for (const field of COMMIT_FIELDS) {
    assert.deepEqual(recordedCommits(asPyRow({ [field]: MIXED_SHA })), [MIXED_SHA.toLowerCase()]);
    assert.deepEqual(recordedCommits(asPyRow({ [field]: OTHER_SHA64 })), [OTHER_SHA64]);
  }
  for (const field of NON_COMMIT_SHA_FIELDS)
    assert.deepEqual(recordedCommits(asPyRow({ [field]: LOCAL_SHA })), []);
  const partialGit = () => ({ code: 0, stdout: `${OTHER_SHA} commit\n`, stderr: "", text: "" });
  assert.equal(sharedCommit(partialGit as never, new Set([OTHER_SHA, LOCAL_SHA])), undefined);
  const failedGit = () => ({ code: 128, stdout: "", stderr: "fatal", text: "" });
  assert.equal(sharedCommit(failedGit as never, new Set([OTHER_SHA])), undefined);
  const unknownGit = () => ({ code: 0, stdout: `${OTHER_SHA} weird\n`, stderr: "", text: "" });
  assert.equal(sharedCommit(unknownGit as never, new Set([OTHER_SHA])), undefined);
});
