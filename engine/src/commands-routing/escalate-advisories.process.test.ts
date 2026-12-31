// The review cap advisories of a typed number, whose rounds a proven pull request recorded: the
// line `escalate` prints and the `ref_shadow` mark on every row it writes, against Python.
import { copyFileSync } from "node:fs";
import { join } from "node:path";

import {
  ledgerRow,
  replace,
  runCases,
  type Case,
  type Edit,
} from "./escalate-harness.process.test.ts";

type Fields = Record<string, unknown>;
const all =
  (...edits: Edit[]): Edit =>
  (config) => {
    for (const edit of edits) edit(config);
  };
const forge = (route?: string, path = "maintainers/orchard"): Fields => ({
  version: 1,
  authority: "github.com",
  repo_path: path,
  kind: "pr",
  item_id: "41",
  proof: { fetch: `github.com/${path}`, ...(route === undefined ? {} : { route }) },
});
const PULL = { ref: "github.com-maintainers-orchard#41", ref_identity: forge() };
const URL_PULL = {
  ref: "https:-github.com-maintainers-orchard-pull-41",
  ref_identity: forge("pull"),
};
const MEADOW = {
  repo: "meadow",
  ref: "github.com-acme-meadow#41",
  ref_identity: forge(undefined, "acme/meadow"),
};
const round = (fields: Fields): Edit =>
  ledgerRow({
    event: "review-round",
    run_id: "review-1",
    result: "findings",
    implementer: "gpt-6-2-sol",
    reviewer: "claude-opus-5-5",
    finding_classes: { "regression-vs-base": 2 },
    ...fields,
  });
const spent = (role: string): Edit => {
  const row = {
    event: "escalate",
    role,
    from: "codex:gpt-6-2-sol@low",
    to: "codex:gpt-6-2-sol@medium",
    cause: "rework",
    ...PULL,
  };
  return all(ledgerRow(row), ledgerRow({ ...row, ts: "2026-12-02T10:14:00+00:00" }));
};
const capped = all(
  ...["review-1", "review-2", "review-3"].map((run) => round({ ...PULL, run_id: run })),
);
const cooling = ledgerRow({
  event: "capacity",
  provider: "claude",
  model: "claude-opus-5-5",
  step: 0,
  until: "2099-01-01T00:00:00+00:00",
});
const orchestrator = {
  "--role": "orchestrator",
  "--coordination": "1",
  "--complexity": null,
  "--risk": null,
};
const typed = { "--ref": "#41" };
const same = "advisory: #41 (cap) current=same shadow=unresolved\n";
const distinct = "advisory: #41 (cap) current=distinct shadow=unresolved\n";

const advised: Case[] = [
  { name: "a round of the pull request", edit: round(PULL), flags: typed, says: same },
  { name: "a round of its URL", edit: round(URL_PULL), flags: typed, says: distinct },
  {
    name: "both spellings mark the rows twice and print the first",
    edit: all(round(URL_PULL), round({ ...PULL, run_id: "review-2" })),
    flags: typed,
    says: distinct,
  },
  { name: "another repository's round", edit: round(MEADOW), flags: typed, says: distinct },
  {
    name: "another repository's legacy round, named by the typed forge ref",
    edit: round({
      repo: "meadow",
      ref: "pr-41",
      ref_identity: {
        version: 1,
        kind: "local",
        namespace: "meadow",
        local_id: "pr-41",
        external: "unverified",
      },
    }),
    flags: { "--ref": "github.com/maintainers/orchard#41" },
    says: "advisory: github.com/maintainers/orchard#41 (cap) current=distinct shadow=unresolved\n",
  },
  {
    name: "a URL whose rounds use the forge ref",
    edit: round(PULL),
    flags: { "--ref": "https://github.com/maintainers/orchard/pull/41" },
    says: "advisory: github.com/maintainers/orchard#41 (cap) current=distinct shadow=same\n",
  },
  {
    name: "a bare number",
    edit: round(PULL),
    flags: { "--ref": "41" },
    says: "advisory: 41 (cap) current=distinct shadow=unresolved\n",
  },
  {
    name: "a dry run prints it and writes nothing",
    edit: round(PULL),
    flags: typed,
    append: ["--dry-run"],
    says: `${same}escalate:`,
  },
  {
    name: "the friction signal of a spent cap carries the mark",
    edit: all(round(MEADOW), spent("implementer")),
    flags: { "--ref": "#41", "--repo-name": "orchard" },
    code: 3,
    says: `${distinct}escalation cap reached (2 of 2)`,
  },
  {
    name: "a cap of zero records a marked friction signal",
    edit: all(
      round(PULL),
      replace("assets.yaml", "preferences:", "preferences:\n  escalation: {max: 0}"),
    ),
    flags: typed,
    code: 3,
    says: `${same}escalation cap reached (0 of 0)`,
  },
  {
    name: "cooldown notes, the advisory and ignored flags keep Python's order",
    edit: all(round(PULL), cooling),
    flags: { ...typed, "--coordination": "1" },
    says: `remaining)\n${same}note: ignored for --role implementer`,
  },
  {
    name: "an approved rung is marked too",
    edit: round(PULL),
    flags: typed,
    append: ["--approved", "--to", "codex:gpt-6-2-sol@xhigh"],
    says: `${same}escalate:`,
  },
  {
    name: "a refused target ends the call before the advisory",
    edit: round(PULL),
    flags: typed,
    append: ["--approved", "--to", "codex:gpt-6-2-sol@low"],
    code: 1,
    quiet: true,
    says: "error: --to scores",
  },
  {
    name: "findings below the threshold print it",
    edit: round(PULL),
    flags: { ...typed, "--cause": "findings", "--findings": "1" },
    quiet: true,
    says: `${same}action: no escalation`,
  },
  {
    name: "a number's own rounds need Python",
    edit: round({ ref: "#41" }),
    flags: typed,
    reason: "an unverified number's own rounds print an advisory",
  },
];

const named: Edit = (config) => {
  copyFileSync(join(config, "ledger.jsonl"), join(config, "../../../orchard/named.jsonl"));
};
const decided = round({ ...PULL, cap_decision: "land" });
const inspect = "action: hold review; inspect identity with orch.py correct-identity";
const identity: Case[] = [
  { name: "holds a worker", flags: {} },
  { name: "holds an orchestrator", flags: orchestrator },
  {
    name: "holds before a refused target",
    append: ["--approved", "--to", "codex:gpt-6-2-sol@low"],
  },
  {
    name: "holds with the ledger the call names",
    append: ["--ledger", "named.jsonl"],
    edit: named,
  },
  { name: "holds after the cooldown notes", edit: cooling },
].map(({ name, flags, append = [], edit }) => ({
  name: `a cap decision the number cannot prove ${name}`,
  edit: edit === undefined ? decided : all(decided, edit),
  flags: { ...typed, ...flags },
  append,
  code: 3,
  quiet: true,
  says: inspect,
}));

const label: Case = {
  name: "a label at its review cap names that cap when an orchestrator has no escalation left",
  edit: all(
    round({ ref: "item-7" }),
    replace("assets.yaml", "preferences:", "preferences:\n  orchestrator: {max_escalations: 0}"),
    replace(
      "../../../orchard/.agents/orchestration.md",
      "- Land: queue",
      '- Land: queue\n- Review-options: {"max_rounds": 1}',
    ),
  ),
  flags: orchestrator,
  code: 3,
  says: "action: run orch.py review-round --cap --ref item-7",
};
const spentRounds: Case[] = [{}, orchestrator].map((flags) => ({
  name: `rounds up to the review cap hold the ${"--role" in flags ? "orchestrator" : "worker"}`,
  edit: capped,
  flags: { ...typed, ...flags },
  code: 3,
  quiet: true,
  says: inspect,
}));

const url = (path: string): string => `https://github.com/${path}/pull/41`;
const [own, other] = [url("maintainers/orchard"), url("acme/meadow")];
/** The refs Python must judge keep going to it, with no lock and no row, when an advisory is due. */
const unproven = [
  [other, "no remote proves the ref"],
  [`${other}/`, "escalation ref or checkout"],
  [`${own}/`, "escalation ref or checkout"],
  [`${own}?a=1`, "a URL can draw an advisory"],
  [`${own}#about`, "a URL can draw an advisory"],
  [own.replace("github.com", "GitHub.com"), "escalation ref or checkout"],
  [url("maintainers/orchard.git"), "ref form needs the claim rules"],
  ["github.com/acme/meadow#41", "no remote proves the ref"],
].map(([ref = "", reason = ""]): Case => ({
  name: `${ref} needs Python though rounds draw an advisory`,
  edit: all(round(PULL), round({ ...MEADOW, run_id: "review-2" })),
  flags: { "--ref": ref },
  reason,
}));

/** The rounds reach the review cap under another spelling, so the hold and the advisory meet. */
const heldAdvised: Case = {
  name: "a URL at its review cap prints the advisory before the hold",
  edit: capped,
  flags: { "--ref": own },
  code: 3,
  quiet: true,
  says: "current=distinct shadow=same\naction: run orch.py review-round --cap",
};

runCases([heldAdvised, ...advised, ...identity, ...spentRounds, label, ...unproven]);
