// The review cap advisories of a typed number, whose rounds a proven pull request recorded: the
// line `escalate` prints and the `ref_shadow` mark on every row it writes, against Python.
import { copyFileSync } from "node:fs";
import { join } from "node:path";

import {
  LABEL_ROUNDS,
  MEADOW,
  PULL,
  URL_PULL,
  all,
  capped,
  cooling,
  distinct,
  labelRounds,
  orchestrator,
  own,
  pr41,
  replaceIn,
  round,
  row,
  same,
  typed,
  unresolved,
  type Fields,
} from "./escalate-advisories.fixture.ts";
import { runCases, type Case, type Edit } from "./escalate-harness.process.test.ts";

const spent = (role: string): Edit => {
  const fields = {
    event: "escalate",
    role,
    from: "codex:gpt-6-2-sol@low",
    to: "codex:gpt-6-2-sol@medium",
    cause: "rework",
    ...PULL,
  };
  return all(row(fields), row({ ...fields, ts: "2026-12-02T10:14:00+00:00" }));
};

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
      replaceIn("assets.yaml", "preferences:", "preferences:\n  escalation: {max: 0}"),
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
    replaceIn("assets.yaml", "preferences:", "preferences:\n  orchestrator: {max_escalations: 0}"),
    replaceIn(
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

/** The rounds reach the review cap under another spelling, so the hold and the advisory meet. */
const heldAdvised: Case = {
  name: "a URL at its review cap prints the advisory before the hold",
  edit: capped,
  flags: { "--ref": own },
  code: 3,
  quiet: true,
  says: "current=distinct shadow=same\naction: run orch.py review-round --cap",
};

/** The next escalation reads the marked rows the first one wrote. */
const marks = (...pairs: (readonly [string, string])[]) => ({
  ref_shadow: pairs.map(([current, shadow]) => ({ reader: "cap", current, shadow })),
});
const again = (fields: Fields, shadow: Fields): Edit =>
  row({
    event: "escalate",
    role: "implementer",
    from: "codex:gpt-6-2-sol@low",
    to: "codex:gpt-6-2-sol@medium",
    cause: "rework",
    ...fields,
    ...shadow,
  });
const shorthand = {
  ref: "#41",
  ref_identity: { version: 1, kind: "unverified", item_kind: "unknown", item_id: "41", claim: "" },
};
const next: Case[] = [
  {
    name: "a label reads the escalation it marked",
    edit: all(labelRounds("n"), again(LABEL_ROUNDS["i"] ?? {}, marks(["same", "unresolved"]))),
    flags: pr41,
    says: `${unresolved("same")}escalate:`,
  },
  {
    name: "a label reads an escalation marked twice",
    edit: all(
      labelRounds("nf"),
      again(LABEL_ROUNDS["i"] ?? {}, marks(["same", "unresolved"], ["distinct", "unresolved"])),
    ),
    flags: pr41,
    says: `${unresolved("same")}escalate:`,
  },
  {
    name: "a label's own escalation is no round, so it draws no advisory",
    edit: again({ ref: "pr-41" }, {}),
    flags: pr41,
    says: "escalate:",
  },
  {
    name: "a label's own escalation leaves the advisory to another repository's round",
    edit: all(again({ ref: "pr-41" }, {}), labelRounds("f")),
    flags: pr41,
    says: `${unresolved("distinct")}escalate:`,
  },
  {
    name: "a number reads the escalation it marked",
    edit: all(round(PULL), again(shorthand, marks(["same", "unresolved"]))),
    flags: typed,
    says: `${same}escalate:`,
  },
  {
    name: "a URL reads the escalation it marked",
    edit: all(round(PULL), again(URL_PULL, marks(["distinct", "same"]))),
    flags: { "--ref": own },
    says: "current=distinct shadow=same\nescalate:",
  },
];

runCases([heldAdvised, ...advised, ...identity, ...spentRounds, label, ...next]);
