// Literal cases for the landing policy (L3.1-L3.17) and the repository name helpers.
import assert from "node:assert/strict";
import { test } from "node:test";

import type { YamlMap, YamlValue } from "../../core/yaml.ts";
import {
  aliasRepo,
  LandingError,
  landingPolicy,
  policyKey,
  repoAliases,
  repoKey,
  validRepoName,
} from "./entry.ts";
import type { LandingPolicy, LandingStop, PolicyFacts, PolicyInput } from "./entry.ts";

const yaml = (value: unknown): YamlValue =>
  Array.isArray(value)
    ? value.map(yaml)
    : typeof value === "object" && value !== null
      ? new Map(Object.entries(value).map(([key, entry]) => [key, yaml(entry)]))
      : (value as YamlValue);
const NOW = { ms: Date.parse("2026-12-21T10:00:00Z"), offsetMinutes: 0 };
const ITEM = { repo: "github.com/o/r", itemId: "12" };
const STATE = {
  repo: ITEM.repo,
  target: "github.com/o/r#12",
  base: "c".repeat(40),
  base_ref: "main",
  head: "a".repeat(40),
};

function facts(overrides: Partial<PolicyFacts> = {}): PolicyFacts {
  return {
    router: { admissionHold: () => null, bundle: () => null },
    now: () => NOW,
    checkoutRef: (ref) => ref,
    projectRepoName: () => "repo-p",
    isWorkTree: () => true,
    logRepo: () => "repo-l",
    checkoutIdentity: () => ({ names: ["repo-a"], inferred: ["repo-i"] }),
    ledgerRepos: () => [],
    reviewOptions: (defaults) => ({
      cross_family_high_risk: false,
      scoped_cross_family_requirement: null,
      defaults,
    }),
    legacyItemRefs: () => [],
    highRisk: () => false,
    ...overrides,
  };
}

type Case = {
  a?: Record<string, unknown>;
  view?: unknown;
  raw?: unknown;
  parsed?: Record<string, unknown>;
} & Partial<Pick<PolicyInput, "facts" | "loaded" | "prepared" | "localTip">>;
function decide(c: Case = {}): LandingPolicy | LandingStop {
  const a = { ref: "PR-1", now: "2026-12-21T10:00:00Z", ...c.a };
  return landingPolicy({
    a,
    replay: a,
    assets: yaml(c.view ?? {}) as YamlMap,
    rawAssets: yaml(c.raw ?? {}) as YamlMap,
    policy: (c.parsed ?? {}) as PolicyInput["policy"],
    prepared: c.prepared ?? null,
    adapter: null,
    readJson: () => ({}),
    emit: () => undefined,
    receiptMode: c.prepared !== undefined,
    localTip: c.localTip ?? null,
    loaded: c.loaded ?? { invalid: false, identity: { "Repo-name": "repo-a" } },
    facts: c.facts ?? facts(),
  });
}
const held = (result: LandingPolicy | LandingStop) => {
  assert.ok("rc" in result);
  return [result.rc, result.lastReason, result.action];
};
const passed = (result: LandingPolicy | LandingStop): LandingPolicy => {
  assert.ok(!("rc" in result), JSON.stringify(result));
  return result;
};
const forge = { prepared: { item: ITEM, state: STATE } };
const legacyRefs = (refs: unknown) => ({ preferences: { review: { legacy_item_refs: refs } } });
const owner = (repo: string) => [
  { item: { repo: "github.com:443/O/R.git", itemId: "12" }, row: { repo, ref: "PR-1" } },
];

void test("L3.1 holds a scoped legacy association in receipt mode or with a pending land follow-up", () => {
  const raw = { harnesses: { codex: legacyRefs(null) } };
  const text = "hold landing; put preferences.review.legacy_item_refs in base assets.yaml";
  assert.deepEqual(held(decide({ raw, ...forge })), [3, "association-scope", text]);
  const view = { followups: [{ kind: "resume", needs: " !x" }] };
  assert.deepEqual(held(decide({ raw, view })), [3, "association-scope", text]);
  passed(decide({ raw, view: { followups: [{ kind: "resume", needs: "x" }] } }));
});

void test("L3.3-L3.9 decide the repository identity", () => {
  const repoName = "hold landing; pass a canonical repository name or alias with --repo-name";
  for (const name of ["bad/name", "", ".."])
    assert.deepEqual(held(decide({ a: { repo_name: name } })), [3, "repo-name", repoName]);
  assert.equal(passed(decide({ a: { repo_name: " repo-a " } })).repo, "repo-a");
  const alias = (plan: boolean, conflict: boolean) =>
    decide({
      a: { plan },
      facts: facts({
        router: {
          admissionHold: () => "resolve the alias switch",
          bundle: () => ({ resolvedProject: null, labelConflict: conflict }),
        },
      }),
    });
  assert.deepEqual(held(alias(true, true)), [0, null, "resolve the alias switch"]);
  assert.deepEqual(held(alias(false, true)), [3, null, "resolve the alias switch"]);
  const unnamed = { a: { repo_name: "repo-a" }, loaded: { invalid: false, identity: {} } };
  const unreadable = decide({ ...unnamed, facts: facts({ isWorkTree: () => false }) });
  assert.deepEqual(held(unreadable), [
    3,
    "checkout-unreadable",
    "hold landing; pass a git checkout with --repo-dir",
  ]);
  const ledger = decide({ facts: facts({ ledgerRepos: () => null }) });
  assert.deepEqual(held(ledger), [
    3,
    "review-ledger",
    "hold landing; restore access to the review ledger",
  ]);
  const other = decide({ a: { repo_name: " repo-z " } });
  const map =
    "ask the owner to decide whether to map repo-z to repo-a in preferences.ledger.repo_aliases";
  assert.deepEqual(held(other), [3, "repo-identity", map]);
  assert.deepEqual("rc" in other && other.gate, { repo: "repo-a", now: NOW.ms, grants: {} });
  const aliased = { preferences: { ledger: { repo_aliases: { "repo-z": "repo-a" } } } };
  const policy = passed(decide({ a: { repo_name: "repo-z" }, view: aliased }));
  assert.deepEqual(
    [policy.repo, policy.fixedRepo, [...policy.trustedNames], [...policy.names]],
    ["repo-a", true, ["repo-a"], ["repo-a", "repo-i"]],
  );
});

void test("L3.N1-L3.N5 pick the identity name by its source", () => {
  const strict: boolean[] = [];
  const named = facts({ ledgerRepos: (_ref, isStrict) => (strict.push(isStrict), []) });
  assert.equal(passed(decide({ a: { base: "b".repeat(40) }, facts: named })).repo, "repo-a");
  assert.equal(passed(decide({ ...forge, loaded: { invalid: false, identity: {} } })).repo, "r");
  assert.equal(
    passed(decide({ localTip: "e".repeat(40), loaded: { invalid: false, identity: {} } })).repo,
    "repo-p",
  );
  assert.equal(passed(decide({ loaded: { invalid: false, identity: {} } })).repo, "repo-l");
  assert.deepEqual(strict, [true]);
});

void test("L3.10-L3.11 check the owner association of a forge item", () => {
  const repair = "hold landing; repair preferences.review.legacy_item_refs in assets.yaml";
  const rejected = facts({ legacyItemRefs: (value) => (value instanceof Map ? [] : null) });
  assert.deepEqual(held(decide({ ...forge, raw: legacyRefs(null), facts: rejected })), [
    3,
    "association-policy",
    repair,
  ]);
  passed(decide({ ...forge, facts: rejected }));
  const elsewhere = decide({ ...forge, facts: facts({ legacyItemRefs: () => owner("repo-q") }) });
  const repo = "hold landing; use the ledger repository in the owner's legacy item association";
  assert.deepEqual(held(elsewhere), [3, "association-repo", repo]);
  const granted = passed(
    decide({ ...forge, facts: facts({ legacyItemRefs: () => owner("repo-a") }) }),
  );
  assert.deepEqual(granted.legacyItem, { repo: "repo-a", ref: "PR-1" });
  assert.equal((granted.gate.grants["association"] ?? "").length, 64);
});

void test("L3.12-L3.15 choose the review options, the risk and the queue", () => {
  const invalid = passed(
    decide({ loaded: { invalid: true, identity: { "Repo-name": "repo-a" } } }),
  );
  assert.deepEqual(invalid.options, {
    cross_family_high_risk: "strict",
    scoped_cross_family_requirement: "strict",
    defaults: true,
    allow_authorized_exception: false,
  });
  const family = "hold landing; repair preferences.review.cross_family_high_risk in assets.yaml";
  for (const value of [null, "bogus", 1])
    assert.deepEqual(
      held(decide({ view: { preferences: { review: { cross_family_high_risk: value } } } })),
      [3, "family-policy", family],
    );
  const declared = { "Review-options": { cross_family_high_risk: false } };
  passed(
    decide({
      view: { preferences: { review: { cross_family_high_risk: null } } },
      parsed: declared,
    }),
  );
  const cross = (risk: () => boolean) =>
    facts({
      reviewOptions: () => ({
        cross_family_high_risk: "strict",
        scoped_cross_family_requirement: null,
      }),
      highRisk: risk,
    });
  assert.equal(passed(decide({ facts: cross(() => true) })).required, true);
  const failing = cross(() => {
    throw new LandingError("pass the current --base and --head to classify changed paths");
  });
  assert.deepEqual(held(decide({ facts: failing })), [
    3,
    "risk-evidence",
    "hold landing; pass the current --base and --head to classify changed paths",
  ]);
  const bogus = { preferences: { landing: { merge_queue: "bogus" } } };
  const queue =
    "hold landing; set preferences.landing.merge_queue to auto, off or required in assets.yaml";
  assert.deepEqual(held(decide({ view: bogus })), [3, "merge-queue", queue]);
  assert.equal(passed(decide({ view: bogus, a: { _observed_landing: true } })).queue, false);
});

void test("the repository name helpers mirror Python", () => {
  assert.deepEqual(["a/b/", " x ", "/..", "", "a\\b"].map(repoKey), [
    "b",
    "x",
    "unknown",
    ".",
    "b",
  ]);
  const aliases = repoAliases(
    yaml({
      preferences: { ledger: { repo_aliases: { b: "a", a: "b", c: "x/b", " ": "z" } } },
    }) as YamlMap,
  );
  assert.deepEqual(Object.fromEntries(aliases), { b: "a", a: "a", c: "a" });
  assert.equal(aliasRepo("path/to/c", aliases), "a");
  assert.equal(aliasRepo(5, aliases), null);
  assert.deepEqual(["repo.x-1_", ".", "a b", ""].map(validRepoName), [true, false, false, false]);
  assert.equal(policyKey({ repo: "github.com:0443/O/R.git", itemId: "7" }), "github.com/o/r#7");
  assert.equal(policyKey({ repo: "host:8443/G/R", itemId: "7" }), "host:8443/G/R#7");
});
