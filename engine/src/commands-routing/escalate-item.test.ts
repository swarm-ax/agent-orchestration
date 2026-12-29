// Which rows the findings total takes for one item. The totals are Python's `finding_total` reader.
import assert from "node:assert/strict";
import test from "node:test";

import { refIdentity } from "../commands/ledger/attempt.ts";
import { Deferral } from "../commands/shared/result.ts";
import { belongs } from "./escalate-item.ts";

type At = Parameters<typeof belongs>[1];
type Row = Parameters<typeof belongs>[0];

const REPO = "maintainers/orchard";
const forge = (item: string, path = REPO, kind = "pr") => ({
  version: 1,
  authority: "github.com",
  repo_path: path,
  kind,
  item_id: item,
  proof: { fetch: `github.com/${path}`, ...(kind === "issue" ? { route: "issues" } : {}) },
});

function at(ref: string, identity: Record<string, unknown>, number?: string): At {
  return {
    repo: "orchard",
    item: {
      ref,
      repo: "orchard",
      aliases: new Map([["orchard-old", "orchard"]]),
      number,
      identity,
      names: (held) => held.toLowerCase().includes(number ?? ref.toLowerCase()),
      elsewhere: (row) => (row.repo === "canyon" ? undefined : false),
    },
  };
}
const typed = (ref: string): At => at(ref, refIdentity("orchard", ref), "41");
const proven = at("github.com-maintainers-orchard#41", forge("41"), "41");
const label = at("fix-x", refIdentity("orchard", "fix-x"));
const slashed = at("fix-x", refIdentity("orchard", "fix/x"));
const number = (item: string, kind = "unknown", claim = "") => ({
  ref_identity: { version: 1, kind: "unverified", item_kind: kind, item_id: item, claim },
});
const spaced = at("PR-41", number("41", "pr").ref_identity, "41");
const named = (id: string, namespace = "orchard") => ({
  ref_identity: { version: 1, kind: "local", namespace, local_id: id },
});

const row = (ref: unknown, fields: Row = {}): Row => ({
  event: "review-round",
  repo: "orchard",
  result: "findings",
  ref,
  ...fields,
});
const clean = { result: "clean" };
const spent = { event: "escalate", result: undefined };
const PULL = "github.com-maintainers-orchard#41";
const held = { ref_identity: forge("41") };

type Expected = boolean | "defer";
const cases: [string, At, Row, Expected][] = [
  ["a blocking round under another spelling", typed("41"), row("#41"), true],
  ["a clean round under another spelling", typed("41"), row("#41", clean), false],
  ["a clean round under the typed spelling", typed("41"), row("41", clean), true],
  ["an escalation under another spelling", typed("41"), row("#41", spent), false],
  ["an escalation under the typed spelling", typed("41"), row("41", spent), true],
  ["a typed pr- number keeps its own label", typed("pr-41"), row("pr-41", clean), true],
  ["a blocking round of the proven request", typed("41"), row(PULL, held), true],
  ["a clean round of the proven request", typed("41"), row(PULL, { ...held, ...clean }), false],
  ["the proven request takes its own clean round", proven, row(PULL, { ...held, ...clean }), true],
  ["the proven request takes a short blocking round", proven, row("#41"), true],
  ["the proven request leaves a short escalation", proven, row("#41", spent), false],
  ["a short clean round can follow a proven run", proven, row("#41", clean), "defer"],
  [
    "another proven request",
    proven,
    row("github.com-maintainers-orchard#8", { ref_identity: forge("8") }),
    false,
  ],
  [
    "another repository's request under this project",
    proven,
    row("github.com-acme-meadow#41", { ref_identity: forge("41", "acme/meadow") }),
    "defer",
  ],
  [
    "the issue of the same number",
    typed("41"),
    row("https:-github.com-maintainers-orchard-issues-41", {
      ref_identity: forge("41", REPO, "issue"),
    }),
    "defer",
  ],
  ["a forge identity under a foreign label", typed("41"), row("qa-41", held), "defer"],
  ["another project's row", typed("41"), row("#41", { repo: "meadow" }), false],
  ["another project the scan cannot read", typed("41"), row("#41", { repo: "canyon" }), "defer"],
  ["a legacy spelling of the label", label, row("fix x"), "defer"],
  ["another label with an identity that names it", label, row("other", named("a/fix-x")), "defer"],
  ["a row without a project", typed("41"), row("#41", { repo: undefined }), "defer"],
  ["an aliased project", typed("41"), row("#41", { repo: "orchard-old" }), true],
  ["a ref that is no text", typed("41"), row(41), false],
  ["a ref that names nothing here", typed("41"), row("item-9"), false],
  ["an uncleaned label", label, row("fix/x", { ref: "fix-x y" }), "defer"],
  ["a number the cut label loses", typed("41"), row("x".repeat(70) + "#41"), "defer"],
  // The whole command hands these two rows to Python before it counts them.
  ["a number behind an underscore", typed("41"), row("pr_41"), true],
  ["a number behind a hash", typed("41"), row("pr#41"), true],
  // A blank ref names nothing, so its missing project is not read.
  ["a blank ref", at("it", refIdentity("orchard", "it")), row(" ", { repo: undefined }), false],
  ["a linked row", label, row("fix-x", { amends: "a".repeat(64) }), "defer"],
  ["an unknown identity shape", label, row("fix-x", { ref_identity: { version: 2 } }), "defer"],
  [
    "a claim on another repository",
    typed("41"),
    row("#41", number("41", "unknown", "acme/meadow")),
    "defer",
  ],
  ["a number that disagrees with its identity", typed("41"), row("#41", number("8")), "defer"],
  ["a number typed with a space, clean", spaced, row("PR-41", clean), false],
  [
    "the same identity typed with a space, clean",
    spaced,
    row("PR-41", { ...clean, ...number("41", "pr") }),
    false,
  ],
  ["a number typed with a space, blocking", spaced, row("PR-41"), true],
  ["a slash typed against its clean label", slashed, row("fix-x", clean), false],
  ["a slash typed against its blocking label", slashed, row("fix-x"), true],
  ["the same slash", slashed, row("fix-x", { ...clean, ...named("fix/x") }), true],
  ["another namespace", label, row("fix-x", named("fix-x", "meadow")), "defer"],
  ["a label that disagrees with its identity", label, row("fix-x", named("other")), "defer"],
  [
    "a longer label that disagrees with its identity",
    typed("41"),
    row("qa-41", named("other")),
    "defer",
  ],
  ["a longer label", typed("41"), row("qa-41", named("qa-41")), false],
  ["a number under a project name", typed("41"), row("orchard#41"), "defer"],
  [
    "another request of a repository that holds the number",
    typed("41"),
    row("github.com-maintainers-orchard41#8", {
      ref_identity: forge("8", "maintainers/orchard41"),
    }),
    false,
  ],
];

for (const [name, item, stored, expected] of cases)
  void test(name, () => {
    if (expected === "defer") assert.throws(() => belongs(stored, item, true), Deferral);
    else assert.equal(belongs(stored, item, true), expected);
  });
