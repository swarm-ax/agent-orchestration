// The refs and checkouts `escalate` reads beyond a plain label at the root of its repository.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import test from "node:test";

import {
  argsOf,
  ledgerName,
  ledgerRow,
  replace,
  runCases,
  sandbox,
  type Case,
  type Edit,
} from "./escalate-harness.process.test.ts";

const all =
  (...edits: Edit[]): Edit =>
  (config) => {
    for (const edit of edits) edit(config);
  };
const later = { ts: "2026-12-02T10:14:00+00:00" };
const spent = (fields: Record<string, unknown>): Edit =>
  ledgerRow({
    event: "escalate",
    role: "implementer",
    from: "codex:gpt-6-2-sol@low",
    to: "codex:gpt-6-2-sol@medium",
    cause: "rework",
    ...fields,
  });
const round = (fields: Record<string, unknown>): Edit =>
  ledgerRow({
    event: "review-round",
    run_id: "review-1",
    result: "findings",
    implementer: "gpt-6-2-sol",
    reviewer: "claude-opus-5-5",
    finding_classes: { "regression-vs-base": 2 },
    ...fields,
  });
const oneRound = replace(
  "../../../orchard/.agents/orchestration.md",
  "- Land: queue",
  '- Land: queue\n- Review-options: {"max_rounds": 1}',
);

const forge = (route?: string) => ({
  version: 1,
  authority: "github.com",
  repo_path: "maintainers/orchard",
  kind: route === "issues" ? "issue" : "pr",
  item_id: "41",
  proof: { fetch: "github.com/maintainers/orchard", ...(route === undefined ? {} : { route }) },
});
const local = (id: string) => ({ version: 1, kind: "local", namespace: "orchard", local_id: id });

const PULL = "github.com/maintainers/orchard#41";
const URL_PULL = "https://github.com/maintainers/orchard/pull/41";
const own = { ref: "github.com-maintainers-orchard#41", ref_identity: forge() };

/** Each typed ref, the row an earlier call of it left, and the ref a printed command takes. */
const typed: [string, Record<string, unknown>, string][] = [
  [PULL, own, "'github.com-maintainers-orchard#41'"],
  [
    URL_PULL,
    { ref: "https:-github.com-maintainers-orchard-pull-41", ref_identity: forge("pull") },
    URL_PULL,
  ],
  [
    "https://github.com/maintainers/orchard/issues/41",
    { ref: "https:-github.com-maintainers-orchard-issues-41", ref_identity: forge("issues") },
    "https://github.com/maintainers/orchard/issues/41",
  ],
  ["fix/x", { ref: "fix-x", ref_identity: local("fix/x") }, "fix-x"],
  [
    "feat/abc-41 retry",
    { ref: "feat-abc-41-retry", ref_identity: local("feat/abc-41 retry") },
    "feat-abc-41-retry",
  ],
  [
    "plan:harvest2",
    { ref: "plan:harvest2", ref_identity: local("plan:harvest2") },
    "plan:harvest2",
  ],
];

const refs = typed.flatMap(([ref, row, printed]): Case[] => {
  const flags = { "--ref": ref };
  return [
    { name: `${ref} escalates`, flags, says: `--ref ${printed} --resumed` },
    { name: `${ref} with --full`, flags, append: ["--full"], says: "logged escalate" },
    { name: `${ref} spent one escalation`, flags, edit: spent(row), says: "escalation 2 of 2" },
    {
      name: `${ref} spent its escalations`,
      flags,
      edit: all(spent(row), spent({ ...row, ...later })),
      code: 3,
      says: `--repo orchard --ref ${printed} `,
    },
  ];
});

const admitted: Case[] = [
  {
    name: "a typed ref of 64 characters escalates under its short label",
    flags: { "--ref": `fix/x${"-".repeat(59)}` },
    says: "--ref fix-x --resumed",
  },
];

const reviewed = typed
  .filter(([ref]) => !ref.includes("/issues/"))
  .flatMap(([ref, row, printed]): Case[] => [
    {
      name: `${ref} counts its blocking findings`,
      flags: { "--ref": ref, "--cause": "findings" },
      edit: round(row),
      quiet: true,
      says: "2 < 3",
    },
    {
      name: `${ref} meets its review cap`,
      flags: { "--ref": ref },
      edit: all(round(row), oneRound),
      code: 3,
      quiet: true,
      says: `review-round --cap --ref ${printed} --repo-name`,
    },
  ]);

const deferred = "escalation ref or checkout";
const review = "escalation review hold";
const findings = { "--ref": "fix/x", "--cause": "findings" };
/** Each URL form of another repository's item, and of this one's where only the plain form is read. */
const urls = ["pull", "issues"].flatMap((route) =>
  ["acme/meadow", "maintainers/orchard"].flatMap((repo): [string, string][] => {
    const url = `https://github.com/${repo}/${route}/41`;
    const forms: [string, string][] = [
      [`${url}/`, deferred],
      [`${url}?a=1`, "a URL can draw an advisory"],
      [`${url}#about`, "a URL can draw an advisory"],
      [url.replace("github.com", "GitHub.com"), deferred],
      [url.replace(repo, `${repo}.git`), "ref form needs the claim rules"],
    ];
    return repo === "acme/meadow" ? [[url, "no remote proves the ref"], ...forms] : forms;
  }),
);
const elsewhere = urls.map(([ref, reason]): Case => ({
  name: `${ref} needs Python`,
  flags: { "--ref": ref },
  reason,
}));
const kept: Case[] = [
  ...[
    "orchard#41",
    "maintainers/orchard#41",
    "/tmp/fix-x",
    "pr/41",
    "#fix",
    "fix/x/",
    "fix/#4",
  ].map((ref): Case => ({
    name: `${ref} needs Python`,
    flags: { "--ref": ref },
    reason: deferred,
  })),
  {
    name: "a label past the ledger's length needs Python",
    flags: { "--ref": `fix/${"x".repeat(70)}` },
    reason: deferred,
  },
  ...[
    // Cleaning would shorten each of these to a label the ledger holds.
    `fix/x${"-".repeat(60)}`,
    `item-7${"-".repeat(59)}`,
    `item 7${" ".repeat(59)}`,
  ].map((ref): Case => ({
    name: `a typed ref of ${ref.length} characters that cleans to a short label needs Python`,
    flags: { "--ref": ref },
    reason: deferred,
  })),
  ...elsewhere,
  {
    name: "another repository's pull request needs Python",
    flags: { "--ref": "github.com/acme/meadow#41" },
    reason: "no remote proves the ref",
  },
  { name: "pr 41 escalates", flags: { "--ref": "pr 41" }, says: "--ref pr-41 --resumed" },
  {
    name: "a number escalates without a remote, since it claims no repository",
    flags: { "--ref": "#41" },
    edit: (config) => {
      rmSync(join(config, "../../../orchard/.git/config"));
    },
    says: "escalation 1 of 2",
  },
  {
    name: "a round of the pull request without an identity prints an advisory",
    flags: { "--ref": PULL, "--cause": "findings" },
    edit: round({ ref: own.ref }),
    reason: "other rows name the pull request",
  },
  {
    name: "a round under the clean label prints an advisory",
    flags: { "--ref": "fix/x" },
    edit: round({ ref: "fix-x" }),
    reason: review,
  },
  {
    name: "a round of the clean label itself prints an advisory",
    flags: { "--ref": "fix/x" },
    edit: round({ ref: "fix-x", ref_identity: local("fix-x") }),
    reason: review,
  },
  {
    name: "a cap decision under the clean label needs Python",
    flags: { "--ref": "fix/x" },
    edit: ledgerRow({ event: "review-cap", decision: "close-and-redesign", ref: "fix-x" }),
    reason: review,
  },
  {
    name: "an escalation under the clean label cannot reset the findings",
    flags: findings,
    edit: all(round({ ref: "fix-x", ref_identity: local("fix/x") }), spent({ ref: "fix-x" })),
    reason: review,
  },
  {
    name: "an escalation under the clean label counts for a rework",
    flags: { "--ref": "fix/x" },
    edit: spent({ ref: "fix-x" }),
    says: "escalation 2 of 2",
  },
];

const checkout = (config: string, ...names: string[]): string =>
  join(config, "../../../orchard", ...names);
const notes: Edit = (config) => {
  mkdirSync(checkout(config, "docs/notes"), { recursive: true });
};
const below = (name: string, edit: Edit, spec: Omit<Case, "name"> = {}): Case => ({
  name: `below the root: ${name}`,
  inside: "docs/notes",
  edit: all(notes, edit),
  ...spec,
});

const nested: Case[] = [
  below("a rework escalates", () => undefined, { says: "escalation 1 of 2" }),
  below("the root's policy caps the review", oneRound, {
    code: 3,
    quiet: true,
    says: "review-round --cap --ref item-7",
  }),
  below(
    "a policy file beside the call is not read",
    (config) => {
      mkdirSync(checkout(config, "docs/notes/.agents"));
      writeFileSync(
        checkout(config, "docs/notes/.agents/orchestration.md"),
        "- Repo-name: meadow\n",
      );
    },
    { says: "escalation 1 of 2" },
  ),
  below(
    "a relative ledger stays beside the call",
    (config) => {
      writeFileSync(checkout(config, "docs/notes/own.jsonl"), "");
    },
    { flags: { "--ledger": "own.jsonl" }, says: "escalation 1 of 2" },
  ),
  below("the root's remote proves a pull request", spent(own), {
    flags: { "--ref": PULL },
    says: "escalation 2 of 2",
  }),
  below(
    "a policy file that cannot be read needs Python",
    (config) => {
      symlinkSync("AGENTS.md", checkout(config, "docs/notes/AGENTS.md"));
    },
    { reason: "an input of the write needs Python" },
  ),
  {
    name: "inside the Git directory the checkout has no root",
    inside: ".git",
    reason: deferred,
  },
];

runCases([...refs, ...admitted, ...reviewed, ...kept, ...nested]);

void test("a checkout created around the call while it runs needs Python", (t) => {
  const { box, path, engine } = sandbox(t, notes, "docs/notes");
  const real = path
    .split(delimiter)
    .map((dir) => join(dir, "git"))
    .find((file) => existsSync(file));
  assert.ok(real !== undefined);
  const inner = join(box, "orchard/docs/notes");
  const shim = join(box, "../git");
  // The new checkout appears after the last read of the item, so only the final check can see it.
  writeFileSync(
    shim,
    `#!/bin/sh\n'${real}' "$@"\ncode=$?\ncase "$*" in "config --get remote.origin.url") [ -e '${inner}/.git' ] || '${real}' init -q '${inner}' ;; esac\nexit $code\n`,
    { mode: 0o755 },
  );
  const ledger = join(box, ledgerName);
  const before = readFileSync(ledger, "utf8");
  const result = engine(argsOf({ name: "race" }));
  assert.ok(existsSync(join(inner, ".git")));
  assert.equal(result.status, "defer", JSON.stringify(result));
  assert.equal(readFileSync(ledger, "utf8"), before);
});
