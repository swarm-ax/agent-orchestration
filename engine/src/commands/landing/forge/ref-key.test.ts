// Unit rows for the landing ref key (B6f1a, design K1-K9): `_legacy_pr_url_key`, `github_receipt_key`
// and `landing_ref_key`, each row as Python 3.14 answers it.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Defer } from "../../review/report-text.ts";
import { parseForgeItem } from "../forge-item.ts";
import type { ForgeItem } from "../forge-item.ts";
import { legacyLabel } from "../legacy-item-refs.ts";
import { githubReceiptKey, landingRefKey, legacyPrUrlKey } from "./entry.ts";

const DEFER = "defer";

void test("a legacy pull request URL names its policy repository and item (K1)", () => {
  const rows: readonly (readonly [string, string | null])[] = [
    ["https://github.com/O/R/pull/12", "github.com/o/r#12"],
    ["HTTP://h:080/a/b/pull/3/files?x#y", "h/a/b#3"],
    ["http://h:443/a/b/pull/3", "h:443/a/b#3"],
    ["https://h:0443/a/pull/3/", "h/a#3"],
    ["https://h:80/a/pull/3", "h:80/a#3"],
    ["https://H/a/pull/3", "h/a#3"],
    ["https://h/a.git/pull/3", "h/a#3"],
    ["https://h/a/pull/3/changes/", "h/a#3"],
    ["https://h/a/pull/3/checks", "h/a#3"],
    ["https://h/a/pull/3/Conversation/", "h/a#3"],
    ["https://h/a/pull/3/Commits", "h/a#3"],
    ["https://h/a/pull/3?", "h/a#3"],
    ["https://h/a/pull/3#x y", null],
    ["https://h/a/pull/3/blame", null],
    ["https://h/a/pull/03", null],
    ["https://h/a/pull/0", null],
    ["https://h/a/issues/3", null],
    ["https://h/a/pull/3 x", null],
    ["ftp://h/a/pull/3", null],
    ["https://h/pull/3", null],
    ["https://-h/a/pull/3", null],
    // A host without a port keeps its name, even one that spells a default port.
    ["https://443/o/pull/1", "443/o#1"],
    ["http://80/a/pull/2", "80/a#2"],
    ["https://0443/o/pull/1", "0443/o#1"],
    ["https://h:00/a/pull/3", "h:00/a#3"],
  ];
  for (const [url, expected] of rows) assert.equal(legacyPrUrlKey(url), expected, url);
  // Python's `re.I` folds the Kelvin sign into `k`, so it matches `h/\u212a`.
  assert.throws(() => legacyPrUrlKey("https://h/\u212a/pull/3"), Defer);
});

void test("a historic GitHub slug matches its numeric two-segment repository (K2)", () => {
  const key = githubReceiptKey("github.com/O/R#12");
  assert.ok(key !== null);
  const rows: readonly (readonly [unknown, string | null])[] = [
    ["github.com/O/R#12", "github.com/o/r#12"],
    ["GITHUB.COM-acme-R#12", "github.com/o/r#12"],
    ["github.com-a-b-r#12", "github.com/o/r#12"],
    ["github.com/x/r#12", "github.com/o/r#12"],
    ["github.com/x.y_z-1/r#12", "github.com/o/r#12"],
    ["github.com/x/y/r#12", null],
    ["github.com--r#12", null],
    ["github.com/r#12", null],
    ["github.comXoXr#12", null],
    ["githubXcom/x/r#12", null],
    ["github.com/o/r#120", null],
    ["github.com-o-r#12x", null],
    ["github.com/o/r#13", null],
    ["github.com/o/r#012", null],
    [" github.com/o/r#12", null],
    ["github.com/o/\u212a#12", null],
    // `re.ASCII`: the Kelvin sign is not `k` in an owner either.
    ["github.com/\u212a/r#12", null],
    ["github.com-\u212a-r#12", null],
    [12, null],
    [null, null],
  ];
  for (const [label, expected] of rows) assert.equal(key(label), expected, String(label));
  for (const ref of [
    "github.com/o/r#012",
    "github.com/o/r/s#1",
    "gitlab.com/o/r#1",
    "github.com/o~x/r#1",
    "github.com/o/r#a",
    "github.com/o#1",
    "github.com/\u212a/r#1",
    "",
  ])
    assert.equal(githubReceiptKey(ref), null, ref);
  // The name is a literal: a dot in it matches only a dot.
  const dotted = githubReceiptKey("github.com/o/a.b#1");
  assert.ok(dotted !== null);
  assert.equal(dotted("github.com/o/a.b#1"), "github.com/o/a.b#1");
  assert.equal(dotted("github.com/o/aXb#1"), null);
});

function target(ref: string): ForgeItem {
  const item = parseForgeItem(ref);
  assert.ok(item !== undefined, ref);
  return item;
}

function decide(key: (label: unknown) => string | null, label: unknown): string | null {
  try {
    return key(label);
  } catch (error) {
    assert.ok(error instanceof Defer, String(label));
    return DEFER;
  }
}

const GITHUB = "github.com/Acme/Repo#10";
const GITHUB_ISSUES = [
  "github.com/acme/repo#3",
  "gitlab.example.org/g/p#7",
  "github.com/other/x#5",
  "not a ref",
];
// [label, `landing_ref_key(GITHUB, issues=GITHUB_ISSUES)(label)`]
const GITHUB_ROWS: readonly (readonly [unknown, string | null])[] = [
  // K5: canonical items and legacy URLs in the qualified policy keys.
  ["github.com/Acme/Repo#10", GITHUB],
  ["github.com/acme/repo#10", GITHUB],
  [" github.com/ACME/REPO#10 ", GITHUB],
  ["github.com/acme/repo#3", GITHUB],
  ["gitlab.example.org/g/p#7", GITHUB],
  ["gitlab.example.org:443/g/p.git#7", GITHUB],
  ["github.com/other/x#5", GITHUB],
  ["github.com/other/x#6", "github.com/other/x#6"],
  ["https://github.com/acme/repo/pull/10", GITHUB],
  ["http://github.com:80/Acme/Repo/pull/10/files", GITHUB],
  ["https://github.com/acme/repo/pull/3", GITHUB],
  ["https://github.com/acme/repo/issues/10", "https://github.com/acme/repo/issues/10"],
  // K6: a short path on the target's host.
  ["Acme/Repo#10", GITHUB],
  ["acme/repo#3", GITHUB],
  ["g/p#7", "g/p#7"],
  ["x/y#1", "x/y#1"],
  ["HTTPS://x/y", "HTTPS://x/y"],
  // K2 through the key, and the ledger aliases (K3, K8).
  ["github.com-acme-repo#10", GITHUB],
  ["GitHub.com-ACME-Repo#10", GITHUB],
  ["github.com-x-repo#10", GITHUB],
  ["github.com/x/repo#10", GITHUB],
  ["https:-github.com-Acme-Repo-pull-10", GITHUB],
  ["HTTPS:-GITHUB.COM-ACME-REPO-ISSUES-3", GITHUB],
  ["https:-gitlab.example.org-g-p-pull-7", GITHUB],
  ["github.com-acme-repo#3", GITHUB],
  ["gitlab.example.org-g-p#7", GITHUB],
  // K7: numbers; only items in the target's policy repository alias a bare number.
  ["PR-10", GITHUB],
  ["pr-010", GITHUB],
  ["#10", GITHUB],
  ["10", GITHUB],
  ["010", GITHUB],
  ["#3", GITHUB],
  ["3", GITHUB],
  ["PR-3", GITHUB],
  ["5", "PR-5"],
  ["7", "PR-7"],
  ["#7", "#7"],
  ["PR-99", "PR-99"],
  ["99", "PR-99"],
  ["#0", "#0"],
  ["0", "PR-0"],
  // K8 and K4.
  ["junk", "junk"],
  ["", ""],
  ["   ", ""],
  ["pr-", "pr-"],
  ["#", "#"],
  ["pr-1x", "pr-1x"],
  [null, null],
  [10, null],
  [["x"], null],
  // K9: Python's Unicode case folding, `casefold` and `strip` decide these.
  ["\u3000#10", DEFER],
  ["github.com-acme-repo\u212a#10", DEFER],
  ["pr-\u0661", DEFER],
];

void test("a label names the landing's ref as `landing_ref_key` keys it (K3-K9)", () => {
  const key = landingRefKey(target(GITHUB), GITHUB_ISSUES);
  for (const [label, expected] of GITHUB_ROWS)
    assert.equal(decide(key, label), expected, JSON.stringify(label));
});

const LAB = "gitlab.example.org:0443/G/P#ab_c";
const LAB_ROWS: readonly (readonly [string, string])[] = [
  ["gitlab.example.org/G/P#ab_c", LAB],
  ["gitlab.example.org/g/p#ab_c", "gitlab.example.org/g/p#ab_c"],
  ["gitlab.example.org:443/G/P#ab_c", LAB],
  ["G/P#ab_c", LAB],
  ["PR-9", "PR-9"],
  ["9", "PR-9"],
  ["#9", "#9"],
  ["gitlab.example.org-G-P#x.y", LAB],
  ["gitlab.example.org-g-p#x.y", LAB],
  ["https:-gitlab.example.org-G-P-pull-x.y", LAB],
  ["https:-gitlab.example.org:0443-G-P-pull-x.y", "https:-gitlab.example.org:0443-G-P-pull-x.y"],
  ["gitlab.example.org:0443-G-P#ab-c", "gitlab.example.org:0443-G-P#ab-c"],
  ["ab_c", "ab_c"],
  ["x.y", "x.y"],
];

void test("outside GitHub the case of a repository counts, and only the item's own id aliases (K3)", () => {
  const key = landingRefKey(target(LAB), [
    "gitlab.example.org/g/p#9",
    "gitlab.example.org/G/P#x.y",
  ]);
  for (const [label, expected] of LAB_ROWS) assert.equal(key(label), expected, label);
  // Without issues only the target's own spellings name it.
  const alone = landingRefKey(target(GITHUB), []);
  assert.equal(alone("#3"), "#3");
  assert.equal(alone("acme/repo#10"), GITHUB);
  assert.equal(alone("github.com-acme-repo#10"), GITHUB);
});

void test("a ledger key is no number, and one cut at 64 characters is no alias (K3, K7, K8)", () => {
  // A host may start with a digit, so a ledger key may too: it is no number and keeps its alias.
  const dotted = landingRefKey(target(GITHUB), ["10.0.0.1/g/p#7"]);
  for (const [label, expected] of [
    ["10.0.0.1-g-p#7", GITHUB],
    ["10.0.0.1-G-P#7", GITHUB],
    ["7", "PR-7"],
    ["#7", "#7"],
    ["10x", "10x"],
  ])
    assert.equal(dotted(label), expected, label);
  // `_ledger_ref_key` keeps 64 characters, so a long ref's ledger keys lose the id and alias nothing.
  const LONG = "gitlab.example.org/group/subgroup/a-rather-long-project-name-here#12";
  const long = landingRefKey(target(LONG), []);
  for (const [label, expected] of [
    [
      "gitlab.example.org-group-subgroup-a-rather-long-project-name-her",
      "gitlab.example.org-group-subgroup-a-rather-long-project-name-her",
    ],
    [
      "https:-gitlab.example.org-group-subgroup-a-rather-long-project-n",
      "https:-gitlab.example.org-group-subgroup-a-rather-long-project-n",
    ],
    ["12", LONG],
    ["#12", LONG],
    ["subgroup/a-rather-long-project-name-here#12", "subgroup/a-rather-long-project-name-here#12"],
  ])
    assert.equal(long(label), expected, label);
});

void test("forge policy scope uses the core ledger ref key for unscoped vs possible matching", () => {
  const item = target("forge.example/team/example#7");
  const key = landingRefKey(item, []);
  // Unscoped legacy ref keeps its own label in landingRefKey; legacyLabel rejects spaces and flattens valid labels.
  assert.equal(key("legacy ref"), "legacy ref");
  assert.equal(legacyLabel(item, "legacy ref"), null);
  assert.equal(legacyLabel(item, "legacy-ref"), "legacy-ref");
  // The core ledger key (`cleanRef` of the canonical forge ref) resolves back to the canonical item.
  assert.equal(key("forge.example-team-example#7"), "forge.example/team/example#7");
});
