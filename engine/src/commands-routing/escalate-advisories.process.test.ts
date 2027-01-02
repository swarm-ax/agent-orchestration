// The review cap advisories of a typed number, whose rounds a proven pull request recorded: the
// line `escalate` prints and the `ref_shadow` mark on every row it writes, against Python.
import { copyFileSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";

import {
  ledgerRow,
  replace,
  root,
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

/** The cap command must read the ledger, assets and catalog this call read, not the default ones. */
const spare: Edit = (config) => {
  const to = join(config, "../../../orchard/spare");
  mkdirSync(to);
  for (const name of ["assets.yaml", "ledger.jsonl"])
    copyFileSync(join(config, name), join(to, name));
};
const ASSETS = ["--assets", "spare/assets.yaml"];
const LEDGER = ["--ledger=./spare/ledger.jsonl"];
const CATALOG = ["--catalog", join(root, "skills/agent-orchestration/catalog.yaml")];
const reviewer = { "--role": "reviewer", "--implementer": "claude-haiku-5-5" };
const forgeRef = "github.com/maintainers/orchard#41";
const noEscalation = replace(
  "assets.yaml",
  "preferences:",
  "preferences:\n  orchestrator: {max_escalations: 0}",
);
const CAP = "action: run orch.py review-round --cap --ref 'github.com-maintainers-orchard#41'";
const repeated = [
  ["no path flag", [], ""],
  ["--ledger", LEDGER, " --ledger ./spare/ledger.jsonl"],
  ["--assets", ASSETS, " --assets spare/assets.yaml"],
  ["both", [...LEDGER, ...ASSETS], " --assets spare/assets.yaml --ledger ./spare/ledger.jsonl"],
  ["--catalog", CATALOG, ` --catalog ${CATALOG[1] ?? ""}`],
] as const;
const continued = (
  [
    ["worker", {}, own],
    ["worker", {}, forgeRef],
    ["reviewer", reviewer, own],
    ["reviewer", reviewer, forgeRef],
    ["orchestrator with no escalation left", orchestrator, own],
    ["orchestrator with no escalation left", orchestrator, forgeRef],
  ] as const
).flatMap(([who, flags, ref]) =>
  repeated.map(([name, append, tail]): Case => ({
    name: `${who} at the cap of ${ref}: the command repeats ${name}`,
    edit: all(capped, noEscalation, spare),
    flags: { ...flags, "--ref": ref, "--run-id": null },
    append,
    code: 3,
    says: `${CAP} --repo-name orchard${tail}\n`,
  })),
);
/** With no escalation and no review round left to spend, the friction command names the recorded ref. */
const exhausted = (
  [
    ["a URL whose round uses the forge ref", [PULL], own, "'github.com-maintainers-orchard#41'"],
    ["a forge ref whose round uses the URL", [URL_PULL], forgeRef, URL_PULL.ref],
    ["a URL recorded alike", [URL_PULL], own, own],
    ["a URL without rounds", [{ ref: "item-7" }], own, own],
    ["a URL whose last round uses it", [PULL, URL_PULL], own, own],
  ] as const
).flatMap(([name, rounds, ref, printed]) =>
  [{}, orchestrator].map((flags): Case => ({
    name: `the friction command of ${"--role" in flags ? "an orchestrator" : "a worker"} on ${name}`,
    edit: all(
      ...rounds.map((fields, run) => round({ ...fields, run_id: `review-${run}` })),
      noEscalation,
      replace("assets.yaml", "preferences:", "preferences:\n  escalation: {max: 0}"),
      spare,
    ),
    flags: { ...flags, "--ref": ref },
    append: [...LEDGER, ...ASSETS, ...CATALOG],
    code: 3,
    says: `--ref ${printed} --assets spare/assets.yaml --ledger ./spare/ledger.jsonl --note`,
  })),
);

/** The verification command of a switch repeats the catalog too. */
const switched: Case = {
  name: "the verification command repeats every path flag",
  edit: spare,
  append: [...LEDGER, ...ASSETS, ...CATALOG],
  says: ` --catalog ${CATALOG[1] ?? ""} --ledger ./spare/ledger.jsonl --observed`,
};

/** A host without an assets file repeats them alike. */
const unset: Case[] = repeated.slice(0, 2).map(([name, append, tail]) => ({
  name: `worker without an assets file at the cap: the command repeats ${name}`,
  edit: all(capped, spare, (config) => {
    rmSync(join(config, "assets.yaml"));
  }),
  flags: { "--ref": own, "--run-id": null },
  append,
  code: 3,
  quiet: true,
  says: `${CAP} --repo-name orchard${tail}\n`,
}));

/** A label such as `pr-41` names a pull request no remote proves. `n` is a round of its own without
 * an identity, `i` one that recorded the label's, and `f` another repository's. */
const LABEL_ROUNDS: Record<string, Fields> = {
  n: { ref: "pr-41" },
  i: {
    ref: "pr-41",
    ref_identity: {
      version: 1,
      kind: "local",
      namespace: "orchard",
      local_id: "pr-41",
      external: "unverified",
    },
  },
  f: { ref: "pr-41", repo: "meadow" },
};
const labelRounds = (history: string): Edit =>
  all(
    ...Array.from(history, (kind, at) => round({ ...LABEL_ROUNDS[kind], run_id: `review-${at}` })),
  );
const pr41 = { "--ref": "pr-41" };
const unresolved = (current: string): string =>
  `advisory: pr-41 (cap) current=${current} shadow=unresolved\n`;
const local: Case[] = (
  [
    ["n", "same"],
    ["i", ""],
    ["f", "distinct"],
    ["nnn", "same"],
    ["iii", ""],
    ["inn", ""],
    ["nii", "same"],
    ["nf", "same"],
    ["fn", "distinct"],
    ["if", "distinct"],
    ["fi", "distinct"],
    ["fnnn", "distinct"],
    ["nnnf", "same"],
    ["innnf", "distinct"],
  ] as const
).flatMap(([history, current]) => {
  const atCap = history.replaceAll("f", "").length >= 3;
  return Object.entries({ implementer: {}, reviewer, orchestrator }).map(([role, flags]): Case => {
    const held = atCap && role !== "orchestrator";
    return {
      name: `${role}: a label whose rounds are ${history}`,
      edit: labelRounds(history),
      flags: { ...pr41, ...flags },
      ...(held ? { code: 3 } : {}),
      says: `${current === "" ? "" : unresolved(current)}${held ? "action: run orch.py review-round --cap --ref pr-41" : "escalate:"}`,
    };
  });
});
local.push(
  {
    name: "the friction signal of a label carries its marks",
    edit: all(
      labelRounds("nf"),
      replace("assets.yaml", "preferences:", "preferences:\n  escalation: {max: 0}"),
    ),
    flags: pr41,
    code: 3,
    says: `${unresolved("same")}escalation cap reached (0 of 0)`,
  },
  {
    name: "a label of another repository's round alone keeps its own ref in the friction command",
    edit: all(
      labelRounds("f"),
      replace("assets.yaml", "preferences:", "preferences:\n  escalation: {max: 0}"),
    ),
    flags: pr41,
    code: 3,
    says: "--ref pr-41 --note",
  },
  {
    name: "a proven pull request with its own round and another repository's",
    edit: all(round(PULL), round({ ref: "pr-41", repo: "meadow", run_id: "review-2" })),
    flags: { "--ref": forgeRef },
    says: `advisory: ${forgeRef} (cap) current=distinct shadow=unresolved\nescalate:`,
  },
);

/** Rounds whose ref only resembles the label, alone and next to one under the label itself. An own
 * one that holds the number could be this item's, so Python reads it. */
const near = ["pr-41-fix", "41-fix", "pr-410", "#41", "41", "PR-41", "pr_41", "meadow#41"];
const resembling: Case[] = near.flatMap((ref) =>
  [{}, { repo: "meadow" }].flatMap((repo) =>
    (["", "n", "f"] as const).map((after): Case => ({
      name: `a label after ${"repo" in repo ? "another repository's" : "an own"} ${ref} ${after}`,
      edit: all(round({ ref, ...repo }), labelRounds(after)),
      flags: pr41,
      ...("repo" in repo || ref === "pr-410" ? {} : { reason: "other rows name the pull request" }),
    })),
  ),
);

/** The next escalation reads the marked rows the first one wrote. */
const marks = (...pairs: (readonly [string, string])[]) => ({
  ref_shadow: pairs.map(([current, shadow]) => ({ reader: "cap", current, shadow })),
});
const again = (fields: Fields, shadow: Fields): Edit =>
  ledgerRow({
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

runCases([
  heldAdvised,
  ...advised,
  ...identity,
  ...spentRounds,
  label,
  ...unproven,
  ...continued,
  ...unset,
  ...exhausted,
  switched,
  ...local,
  ...resembling,
  ...next,
]);
