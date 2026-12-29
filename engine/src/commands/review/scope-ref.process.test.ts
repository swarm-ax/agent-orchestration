// Differential matrix for `scope --ref` forge spellings: prior receipt x next receipt x author.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import {
  box,
  type Case,
  differential,
  engine,
  gitEnv,
  HIGH,
  legacyRow as rowAt,
  LOW,
  makeRepo,
  type Repo,
  scopeArgv,
} from "./scope-ref-harness.process.test.ts";

const legacyRow = (ref: string, repo?: string, identity?: object, at = github) =>
  rowAt(ref, at, repo, identity);

const longPath = "org/very-long-group-name/very-long-subgroup-name/long-repo-name";
const github = makeRepo("ghrepo", "https://github.com/org/ghrepo.git");
const other = makeRepo("otherrepo", "https://github.com/org/otherrepo.git");
const gitlab = makeRepo("shortrepo", "https://gitlab.com/org/shortrepo.git");
const long = makeRepo("long-repo-name", `https://gitlab.com/${longPath}.git`);
const port = makeRepo("portrepo", "https://gitlab.example.com:8443/team/portrepo.git");

// Other content, so no commit of `github` exists there.
const distinct = makeRepo("distinct", "https://github.com/org/distinct.git", "uno");
const dotless = makeRepo("nodotport", "https://gitlab:8443/team/nodotport.git");
// Two repositories of one project whose URLs clean to one 64-character ledger key.
const twinPath = `org/${"very-long-group-name/".repeat(3)}`;
const twins = makeRepo("tool", `https://gitlab.com/${twinPath}a/tool.git`);
execFileSync("git", ["remote", "add", "upstream", `https://gitlab.com/${twinPath}b/tool.git`], {
  cwd: twins.dir,
  env: gitEnv,
});

const mixed = makeRepo("MyRepo", "https://gitlab.com/Org/MyRepo.git");

const deepPath = "Org/mid-length-group-name/mid-length-subgroup/MyRepo";
const deep = makeRepo("deep", `https://gitlab.com/${deepPath}.git`);

const tailPath = "Org/very-long-group-name/another-very-long-subgroup/long-MyRepo-01";
const tail = makeRepo("tail", `https://gitlab.com/${tailPath}.git`);

const aliases = join(box, "aliases.yaml");
writeFileSync(aliases, "preferences:\n  ledger:\n    repo_aliases:\n      old-ghrepo: ghrepo\n");

const cross = (repo: Repo, label: string, refs: readonly string[], nextRepo = repo): Case[] =>
  refs.flatMap((prior) =>
    refs.flatMap((ref) =>
      [HIGH, LOW].map((author) => ({
        name: `${label} ${prior} -> ${ref} ${author === HIGH ? "same" : "other"}`,
        repo: nextRepo,
        prior: { repo, ref: prior },
        ref,
        author,
      })),
    ),
  );

const gitlabUrl = (path: string, route: string) => `https://gitlab.com/${path}/-/${route}/7`;

const githubRefs = [
  "https://github.com/org/ghrepo/issues/42",
  "https://github.com/org/ghrepo/pull/42",
  "github.com/org/ghrepo#42",
  "org/ghrepo#42",
  "#42",
  "PR-42",
  "item-7",
];

const pairs: [Repo, string, string][] = [
  [github, "https://github.com:443/org/ghrepo/pull/42", "github.com/org/ghrepo#42"],
  [github, "http://github.com:80/org/ghrepo/pull/42", "org/ghrepo#42"],
  [github, "https://github.com/org/ghrepo.git/pull/42", "org/ghrepo#42"],
  [github, "org/ghrepo.git#42", "org/ghrepo#42"],
  [github, "https://github.com/Org/GhRepo/pull/42", "org/ghrepo#42"],
  [github, "https://github.com/other/x/pull/42", "org/ghrepo#42"],
  [github, "org/other#42", "org/other#42"],
  [github, "other/x#42", "#42"],
  [github, "org/x#43", "#42"],
  [github, "pr-42", "PR-42"],
];

const legacy: [string, string][] = [
  ["item-7", "item-7"],
  ["#42", "#42"],
  ["org/ghrepo#42", "org/ghrepo#42"],
  ["org-ghrepo#42", "org/ghrepo#42"],
  ["github.com/org/ghrepo#42", "org/ghrepo#42"],
  ["github.com/org/ghrepo#42", "github.com/org/ghrepo#42"],
  ["PR-42", "PR-42"],
  ["PR-42", "#42"],
  ["42", "#42"],
  ["https:-github.com-org-ghrepo-pull-42", "https://github.com/org/ghrepo/pull/42"],
  ["org/ghrepo#42", "https://github.com/org/ghrepo/pull/42"],
];

const verified = {
  version: 1,
  authority: "github.com",
  repo_path: "org/ghrepo",
  kind: "pr",
  item_id: "42",
  proof: { fetch: "github.com/org/ghrepo" },
};

const checkoutRefs = [
  "#42",
  "PR-42",
  "org/ghrepo#42",
  "https://github.com/org/ghrepo/pull/42",
  "item-7",
  "org/x#43",
  "#43",
];
const number = (ref: string) => ref.slice(-2);
const IDENTITY = "scope receipt identity";
const ADVICE = "scope unresolved ref advice";
const ARGPARSE = "--ref URL needs argparse";

const one = (name: string, repo: Repo, ref: string, more: Partial<Case> = {}): Case => ({
  name,
  repo,
  ref,
  author: HIGH,
  ...more,
});
const shortMr = gitlabUrl("org/shortrepo", "merge_requests");
const shortIssue = gitlabUrl("org/shortrepo", "issues");
const nodot = "GITLAB:8443/team/nodotport#7";
const twin = (side: string) => `https://gitlab.com/${twinPath}${side}/tool/-/merge_requests/7`;
const adapter = { ...verified, proof: { adapter: "github", target: "github.com/org/ghrepo#42" } };
const routed = (kind: string, route: string) => ({
  ...verified,
  kind,
  proof: { fetch: "github.com/org/ghrepo", route },
});

const longUrl = `https://github.com/org/${"long-name-".repeat(6)}/pull/42`;
const oldName = { ...verified, repo_path: "org/old-name" };
const oldProof = { ...oldName, proof: { fetch: "github.com/org/old-name" } };
const slashed = { ...verified, authority: "github.com/org", repo_path: "ghrepo" };
/** A row another project wrote, which may state the subject's item. */
const elsewhere = (label: string, ref: string, python: number, identity?: object) =>
  one(`elsewhere ${label} -> ${ref} ${JSON.stringify(identity ?? "")}`, github, ref, {
    seed: legacyRow(label, "elsewhere", identity),
    defers: { reason: IDENTITY, python },
  });

const findings: Case[] = [
  // Another project's row in a shared ledger: Python reads it, and here finds no conflict.
  ...["#42", "item-7"].map((ref) =>
    one(`unrelated project ${ref}`, distinct, ref, {
      prior: { repo: github, ref },
      defers: { reason: IDENTITY, python: 0 },
    }),
  ),
  ...["org/shortrepo#7", "gitlab.com/org/shortrepo#7"].map((ref) =>
    one(`full unknown ${ref}`, gitlab, ref, {
      extra: ["--full"],
      defers: { reason: ADVICE, python: 0 },
    }),
  ),
  one("full routed", gitlab, shortMr, { extra: ["--full"] }),
  ...["gitlab.com/org/shortrepo#7", "org/shortrepo#7", shortMr].map((ref) =>
    one(`no identity, then ${ref}`, gitlab, ref, {
      seed: legacyRow("gitlab.com/org/shortrepo#7", "shortrepo", undefined, gitlab),
      defers: { reason: IDENTITY, python: 0 },
    }),
  ),
  one("mixed routes", gitlab, "org/shortrepo#7", {
    prior: { repo: gitlab, ref: shortIssue },
    later: [shortMr],
    defers: { reason: IDENTITY, python: 0 },
  }),
  ...[adapter, routed("pr", "merge"), routed("unknown", "pull"), routed("issue", "pull")]
    .concat([routed("pr", "issues"), routed("pr", "pull"), routed("issue", "issues")])
    .flatMap((identity) =>
      ["org/ghrepo#42", "https://github.com/org/ghrepo/pull/42", "#42"].flatMap((ref) =>
        [HIGH, LOW].map((author) =>
          one(`proof ${JSON.stringify(identity.proof)} ${identity.kind} ${ref}`, github, ref, {
            author,
            seed: legacyRow("org-ghrepo#42", "ghrepo", identity),
          }),
        ),
      ),
    ),
  ...["/files", "/commits/abc123/", "/", "/checks"].map((page) =>
    one(`page ${page}`, github, `https://github.com/org/ghrepo/pull/42${page}`),
  ),
  ...["/bogus", "/commits/nothex", "/Files", "/files/a/b", "/changes/deadBEEF", "/diffs/0123/"].map(
    (page) =>
      one(`page ${page}`, github, `https://github.com/org/ghrepo/pull/42${page}`, {
        defers: { reason: ARGPARSE, python: 0 },
      }),
  ),
  ...["HTTPS://github.com/org/ghrepo/pull/42", "Http://github.com/org/ghrepo/pull/42"].map((ref) =>
    one(`scheme ${ref}`, github, ref, { defers: { reason: ARGPARSE, python: 0 } }),
  ),
  ...cross(dotless, "dotless", [nodot, "team/nodotport#7"]),
  ...cross(mixed, "mixed case", [
    "Org/MyRepo#7",
    "Org/MyRepo.git#7",
    "gitlab.com/Org/MyRepo#7",
    "GITLAB.COM/Org/MyRepo#7",
  ]),
  ...["org/ghrepo#42", "https://github.com/org/ghrepo/pull/42"].map((ref) =>
    one(`moved repository ${ref}`, github, ref, {
      seed: legacyRow("org-old-name#42", "ghrepo", oldProof),
      defers: { reason: IDENTITY, python: 3 },
    }),
  ),
  elsewhere("https:-github.com-org-ghrepo-pull-42", "#42", 3),
  elsewhere(longUrl.replace("//", "/").replaceAll("/", "-").slice(0, 64), longUrl, 3),
  elsewhere("#042", "#42", 3),
  ...cross(deep, "cut input", [`${deepPath}#7`, `GITLAB.COM/${deepPath}#7`]),
  elsewhere(longUrl, longUrl, 3),
  elsewhere(longUrl.replace("/pull/42", "/pull/99"), longUrl, 3),
  elsewhere("item/7", "item-7", 3),
  elsewhere("item-7", "item-7", 3, { ...verified, item_id: "99" }),
  elsewhere("#%342", "#42", 3),
  ...["-42", "99"].map((id) =>
    one(`same label, identity ${id}`, github, "org/ghrepo#42", {
      seed: legacyRow("org-ghrepo#42", "ghrepo", { ...verified, item_id: id }),
    }),
  ),
  ...cross(tail, "long path", [
    `${tailPath}#7`,
    `gitlab.com/${tailPath}#7`,
    `GITLAB.COM/${tailPath}#7`,
  ]),
  ...["files", "commits/abc123"].map((page) =>
    one(`flattened page ${page}`, github, `https://github.com/org/ghrepo/pull/42/${page}`, {
      seed: legacyRow(`https:-github.com-org-ghrepo-pull-42-${page.replace("/", "-")}`),
    }),
  ),
  ...["99", "-42"].map((id) =>
    one(`flattened, identity ${id}`, github, "https://github.com/org/ghrepo/pull/42", {
      defers: { reason: IDENTITY, python: 0, repeat: true },
      seed: legacyRow("https:-github.com-org-ghrepo-pull-42", "ghrepo", {
        ...verified,
        item_id: id,
      }),
    }),
  ),
  elsewhere("item%2D7", "item-7", 0),
  elsewhere("x#item-7", "item-7", 3, { ...verified, item_id: "99" }),
  one("authority with a path", github, "org/ghrepo#42", {
    seed: legacyRow("org-ghrepo#42", "ghrepo", slashed),
  }),
  ...[HIGH, LOW].map((author) =>
    one(`colliding repositories ${author}`, twins, twin("b"), {
      author,
      prior: { repo: twins, ref: twin("a") },
    }),
  ),
];

const cases: Case[] = [
  ...cross(github, "github", githubRefs),
  ...cross(gitlab, "gitlab", [
    gitlabUrl("org/shortrepo", "issues"),
    gitlabUrl("org/shortrepo", "merge_requests"),
    "org/shortrepo#7",
    "gitlab.com/org/shortrepo#7",
    "#7",
  ]),
  ...cross(long, "long", [gitlabUrl(longPath, "issues"), gitlabUrl(longPath, "merge_requests")]),
  ...cross(port, "port", [
    "https://gitlab.example.com:8443/team/portrepo/-/merge_requests/7",
    "gitlab.example.com:8443/team/portrepo#7",
    "team/portrepo#7",
  ]),
  ...pairs.flatMap(([repo, prior, ref]) =>
    [HIGH, LOW].map((author) => ({
      name: `pair ${prior} -> ${ref}`,
      repo,
      prior: { repo, ref: prior },
      ref,
      author,
    })),
  ),
  ...legacy.flatMap(([stored, ref]) =>
    [HIGH, LOW].map((author) => ({
      name: `legacy ${stored} -> ${ref}`,
      repo: github,
      seed: legacyRow(stored),
      ref,
      author,
    })),
  ),
  ...["org/ghrepo#42", "github.com/org/ghrepo#42", "item-7"].map((ref) => ({
    name: `alias ${ref}`,
    repo: github,
    seed:
      ref === "item-7"
        ? legacyRow(ref, "old-ghrepo", {
            version: 1,
            kind: "local",
            namespace: "old-ghrepo",
            local_id: ref,
          })
        : legacyRow("org-ghrepo#42", "old-ghrepo", verified),
    ref,
    author: HIGH,
    extra: ["--assets", aliases],
  })),
  ...cross(github, "checkout", checkoutRefs, other).map((item) =>
    number(item.ref) === number(item.prior?.ref ?? "")
      ? { ...item, defers: { reason: IDENTITY, python: 3 } }
      : item,
  ),
  ...[
    "#42",
    "PR-42",
    "org/ghrepo#42",
    "org/nothing#3",
    "https://github.com/org/ghrepo/pull/42",
  ].map((ref) => ({ name: `empty ${ref}`, repo: other, ref, author: HIGH })),
  ...findings,
];

void test("scope --ref matrix matches Python without falling back to it", async () => {
  await differential(cases);
});

void test("scope --ref refuses credentialed and malformed URLs without echoing them", async () => {
  const secrets = ["hunter2", "s3cr3tvalue"];
  const refs = [
    "https://bot:hunter2@github.com/org/ghrepo/pull/42",
    "https://s3cr3tvalue@github.com/org/ghrepo/pull/42",
    "https://github.com/org/ghrepo/pull/42?access_token=s3cr3tvalue",
    "https://github.com/org/ghrepo/pull/42#access_token=s3cr3tvalue",
    "https://[github.com/org/ghrepo/pull/42?k=s3cr3tvalue",
    "https://github.com/org/ghrepo/pull/42 s3cr3tvalue",
    "https://github.com/org/ghrepo/pull/42\ns3cr3tvalue",
    "https://github.com:999999/org/ghrepo/pull/42",
    "https://github.com/org/../pull/42",
    "https:///pull/42",
  ];
  for (const [index, ref] of refs.entries()) {
    const ledger = join(box, `secret-${index}.jsonl`);
    const [code, stdout, stderr] = await engine(scopeArgv(github, ref, HIGH, ledger), github.dir);
    assert.equal(code, 1, ref);
    for (const secret of secrets) assert.ok(!`${stdout}${stderr}`.includes(secret), ref);
    assert.equal(existsSync(ledger), false, ref);
  }
});
