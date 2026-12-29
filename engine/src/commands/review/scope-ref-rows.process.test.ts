// `scope --ref` beside stored rows only Python projects: other events, flattened URL labels and
// labels that another project wrote.
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import {
  box,
  type Case,
  differential,
  HIGH,
  legacyRow,
  makeRepo,
  type Repo,
} from "./scope-ref-harness.process.test.ts";

const github = makeRepo("ghrepo", "https://github.com/org/ghrepo.git");
const gitlab = makeRepo("shortrepo", "https://gitlab.com/org/shortrepo.git");
const longPath = "Org/very-long-group-name/another-very-long-subgroup/long-MyRepo-01";
const long = makeRepo("long", `https://gitlab.com/${longPath}.git`);

const aliases = join(box, "aliases.yaml");
writeFileSync(aliases, "preferences:\n  ledger:\n    repo_aliases:\n      old-ghrepo: ghrepo\n");

// Its cleaned full spelling is exactly the 64 characters the ledger cuts at.
const exactPath = "Org/mid-length-group-name/mid-length-subgroup/MyRep";
const exact = makeRepo("exact", `https://gitlab.com/${exactPath}.git`);

// A route word in its name, and a URL the ledger cuts inside it.
const routeName = "org/my-issues-very-long-repo-name-for-testing-trunc123";
const routed = makeRepo("routed", `https://github.com/${routeName}.git`);

const IDENTITY = "scope receipt identity";
const ARGPARSE = "--ref URL needs argparse";
const deferred = (python: number, reason = IDENTITY) => ({ defers: { reason, python } });
const one = (name: string, repo: Repo, ref: string, more: Partial<Case> = {}): Case => ({
  name,
  repo,
  ref,
  author: HIGH,
  ...more,
});

const event = (kind: string, ref: string, repo: string) =>
  `${JSON.stringify({ event: kind, repo, ref, base: github.base, head: github.head, ts: "2026-11-30T00:00:00+00:00" })}\n`;

const longUrl = `https://github.com/org/${"long-name-".repeat(6)}/pull/42`;
// F1: a row of another event states the item in a form no number match reads.
const otherEvents: [string, string][] = [
  ["#042", "#42"],
  ["#%342", "#42"],
  [longUrl.replace("//", "/").replaceAll("/", "-").slice(0, 64), longUrl],
  ["item/7", "item-7"],
  ["x#item-7", "item-7"],
];

// F3: the spellings `spelling()` reads a token from.
const tokens = [
  "#item-7",
  "x#./item-7",
  "x#item-7?q=1",
  "https://github.com/org/other/pull/item-7",
  "https:-github.com-org-other-pull-item-7",
  "other-issues-item-7",
];

const pull = "https://github.com/org/ghrepo/pull/42";
const mr = "https://gitlab.com/org/shortrepo/-/merge_requests/7";
const flat = "https:-github.com-org-ghrepo-pull-42";
const issueProof = {
  version: 1,
  authority: "github.com",
  repo_path: "org/ghrepo",
  kind: "issue",
  item_id: "42",
  proof: { fetch: "github.com/org/ghrepo", route: "issues" },
};
const shorthand = (repo: string) => `${repo}/${longPath}#7`;

const proof = (kind: string, route?: string, repo = "github.com/org/ghrepo") => ({
  version: 1,
  authority: repo.split("/")[0],
  repo_path: repo.slice(repo.indexOf("/") + 1),
  kind,
  item_id: "42",
  proof: route === undefined ? { fetch: repo } : { fetch: repo, route },
});
const contradictions: [string, string, object][] = [
  [flat, "kind alone", proof("issue")],
  [flat, "adapter kind", { ...proof("pr"), kind: "issue" }],
  [
    `${flat.replace("-pull-", "-issues-")}`,
    "adapter proof",
    {
      ...proof("pr"),
      proof: { adapter: "github", target: "github.com/org/ghrepo#42" },
    },
  ],
  [pull, "route", issueProof],
  [pull, "kind", proof("issue")],
  [pull, "other host", proof("pr", "merge_requests", "gitlab.com/org/ghrepo")],
  ["org-ghrepo-pull-42", "plain kind", proof("issue")],
  ["org-ghrepo-pull-42", "plain route", issueProof],
];

const longNumber = `#1${"0".repeat(62)}`;

const cases: Case[] = [
  // R3: a cut URL label still states its route.
  ...[`${routeName}#42`, `https://github.com/${routeName}/pull/42`].map((ref) =>
    one(`route in a cut name -> ${ref}`, routed, ref, {
      defers: { reason: IDENTITY, python: 0, repeat: ref.includes("://") },
      prior: { repo: routed, ref: `https://github.com/${routeName}/pull/42` },
    }),
  ),
  // R3: a URL label beside an identity that states no kind.
  ...[pull, flat].map((label) =>
    one(`unknown kind, ${label}`, github, "org/ghrepo#42", {
      ...deferred(0),
      seed: legacyRow(
        label,
        github,
        "ghrepo",
        proof("unknown", undefined, "gitlab.com/org/ghrepo"),
      ),
    }),
  ),
  // R3: labels Python may read otherwise than their identity.
  ...[
    "org-ghrepo-pull-42-FILES",
    "org-ghrepo-pull-42-bogus",
    "org-ghrepo-pull-42-Changes",
    "org-ghrepo-pull-42-files-extra",
    `HTTPS://github.com/org/ghrepo/pull/42`,
    `${pull}/FILES`,
    `${pull}/bogus`,
    "https://github.com/org/ghrepo/issues/42?x=1",
    "https://github.com/org/ghrepo/issues/42#frag",
    "https://github.com/org/ghrepo/pull/99?x=1",
  ].map((label) =>
    one(`odd label ${label}`, github, "org/ghrepo#42", {
      ...deferred(0),
      seed: legacyRow(label, github, "ghrepo", proof("pr", "pull")),
    }),
  ),
  // R3: a label of 64 characters names no item, whatever the identity beside it.
  ...[
    { version: 1, kind: "unverified", item_kind: "unknown", item_id: "99", claim: "" },
    { version: 1, kind: "local", namespace: "MyRep", local_id: "other-item" },
    undefined,
  ].map((identity) =>
    one(`cut label, ${identity?.kind ?? "legacy"}`, exact, `gitlab.com/${exactPath}#7`, {
      ...(identity === undefined ? deferred(0) : {}),
      seed: legacyRow(`gitlab.com-${exactPath.replaceAll("/", "-")}#7`, exact, "MyRep", identity),
    }),
  ),
  ...[undefined, proof("pr")].map((identity) =>
    one(`cut label equals input ${identity?.kind ?? "legacy"}`, github, longNumber, {
      seed: legacyRow(longNumber, github, "ghrepo", identity),
    }),
  ),
  // R2: navigation words are case-sensitive in a flattened label.
  ...["FILES", "Files", "Commits/abc123", "Changes", "Diffs", "Checks", "Overview"].map((page) =>
    one(`capital page ${page}`, github, "org/ghrepo#42", {
      seed: legacyRow(`https:-github.com-org-ghrepo-pull-42-${page.replace("/", "-")}`, github),
      ...deferred(0),
    }),
  ),
  // R2: a label of exactly 64 characters is a cut one.
  ...[`${exactPath}#7`, `gitlab.com/${exactPath}#7`].flatMap((prior) =>
    [`${exactPath}#7`, `gitlab.com/${exactPath}#7`].map((ref) =>
      one(`exact length ${prior} -> ${ref}`, exact, ref, { prior: { repo: exact, ref: prior } }),
    ),
  ),
  // R2: a label's route or number against the stored identity.
  ...contradictions.flatMap(([label, name, identity]) =>
    ["org/ghrepo#42", pull].map((ref) =>
      one(`contradiction ${name} ${ref}`, github, ref, {
        seed: legacyRow(label, github, "ghrepo", identity),
        // Python reads the label's route against the input URL's: it holds those two.
        ...deferred(ref === pull && (name === "route" || name === "other host") ? 1 : 0),
      }),
    ),
  ),
  // R2: a cut label does not carry another item's identity.
  one("cut label, other item", exact, `gitlab.com/${exactPath}#7`, {
    seed: legacyRow(`gitlab.com/${exactPath}#7`.replaceAll("/", "-"), exact, "MyRep", {
      ...proof("unknown", undefined, `gitlab.com/${exactPath}`),
      item_id: "99",
    }),
  }),
  ...["review-round", "review-cap", "select"].flatMap((kind) =>
    ["elsewhere", "ghrepo"].flatMap((repo) =>
      otherEvents.map(([stored, ref]) =>
        one(`${kind} in ${repo} ${stored} -> ${ref}`, github, ref, {
          seed: event(kind, stored, repo),
          // Python holds another project's row, and a cap of this one.
          ...deferred(repo === "ghrepo" && kind !== "review-cap" ? 0 : 3),
        }),
      ),
    ),
  ),
  ...tokens.map((label) =>
    one(`local token ${label}`, github, "item-7", {
      seed: legacyRow(label, github, "elsewhere"),
      ...deferred(3),
    }),
  ),
  // F2: a hex page other than `commits`, on input and as a stored flattened label.
  ...["changes/deadBEEF", "diffs/0123", "files/abc", "checks/1f", "overview/2a"].map((page) =>
    one(`hex page ${page}`, github, `${pull}/${page}`, deferred(0, ARGPARSE)),
  ),
  one("hex page, then shorthand", github, "org/ghrepo#42", {
    prior: { repo: github, ref: `${pull}/changes/deadBEEF` },
    ...deferred(0),
  }),
  one("GitLab hex page, then MR", gitlab, mr, {
    prior: { repo: gitlab, ref: `${mr}/diffs/0123` },
    ...deferred(0),
  }),
  // F4: each label is validated by its own length.
  ...[shorthand("gitlab.com"), shorthand("GITLAB.COM"), `${longPath}#7`].flatMap((prior) =>
    ["gitlab.com", "GITLAB.COM"].map((host) =>
      one(`own length ${prior} -> ${host}`, long, shorthand(host), {
        prior: { repo: long, ref: prior },
      }),
    ),
  ),
  // F5: distinct answers ignore labels, routes contradict, and aliases stay checked.
  one("route contradicts label", github, pull, {
    seed: legacyRow(flat, github, "ghrepo", issueProof),
    defers: { reason: IDENTITY, python: 0, repeat: true },
  }),
  one("issue identity, same label", github, "org/ghrepo#42", {
    seed: legacyRow("org-ghrepo#42", github, "ghrepo", issueProof),
  }),
  one("aliased local row", github, "item-7", {
    seed: legacyRow("item-7", github, "old-ghrepo", {
      version: 1,
      kind: "local",
      namespace: "old-ghrepo",
      local_id: "item/7",
    }),
    extra: ["--assets", aliases],
    ...deferred(1),
  }),
];

void test("scope --ref leaves rows only Python projects to Python", async () => {
  await differential(cases);
});
