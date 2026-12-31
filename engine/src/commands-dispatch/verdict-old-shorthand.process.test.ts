import { createHash } from "node:crypto";

// Rows of the same item that an old `orch.py` stored as `#N`, with no `ref_identity`, beside a
// receipt that names it in full: the engine against `orch.py`, and a defer for the rest.
import { pythonRegex } from "../parity/regex.ts";
import { cleanRef } from "../projection/clean-ref.ts";
import {
  assets,
  flags,
  identity,
  lines,
  NOW,
  receipt,
  ref,
  rounds,
  runCases,
  type Case,
  type Fields,
} from "./verdict-harness.process.test.ts";

const HELD = pythonRegex("inspect identity");
const bare = { ref: "#12", ref_identity: undefined };
const old = (event: string, over: Fields = {}): Fields =>
  receipt({
    ...bare,
    event,
    ts: "2026-02-01T11:00:00+00:00",
    run_id: "old-1",
    exact_shorthand: undefined,
    ...over,
  });
const bind = (over: Fields = {}): Fields =>
  old("select", { worker_run: "turn-1", exact_run: true, verified: true, ...over });
const encoded = bind({ worker_run: "thread%3Aturn%251" });
const turn = "thread%3Aturn";
const bare618 = bind({ exact_run: undefined, exact_shorthand: true });

const many = (count: number): Fields[] =>
  Array.from({ length: count }, (_, at) => bind({ run_id: `old-${at}`, worker_run: `turn-${at}` }));

const beside = (name: string, rows: Fields[], spec: Partial<Case> = {}): Case => ({
  name,
  ledger: lines(receipt(), ...rows),
  ...spec,
});
const implementer = (name: string, rows: Fields[], spec: Partial<Case> = {}): Case => ({
  name: `implementer ${name}`,
  ledger: lines(receipt({ role: "implementer" }), ...rows),
  ...spec,
});

const ROWS: [string, Fields[]][] = [
  ["a bare select", [bind()]],
  ["an old bind without exact_run", [bare618]],
  ["a percent-encoded exact turn", [encoded]],
  ["a percent-encoded turn equal to this one", [bind({ worker_run: "run%2D1" })]],
  ["this call's turn", [bind({ worker_run: "run-1" })]],
  ["a bare receipt", [old("select-receipt", { exact_shorthand: true })]],
  ["a select floor", [old("select-floor")]],
  ["a dispatch check", [old("dispatch-check", { result: "ok" })]],
  ["a mismatched dispatch check", [old("dispatch-check", { result: "mismatch" })]],
  ["a completion", [old("complete", { result: "ok", worker_run: "turn-1" })]],
  ["an escalation", [old("escalate")]],
  ["a friction", [old("friction", { component: "tooling" })]],
  [
    "a whole old attempt",
    [old("select-receipt"), bind(), old("dispatch-check"), old("complete"), encoded],
  ],
];

const answered: Case[] = [
  beside("a mismatch beside old rows", [bind()], {
    args: flags({ "--effort": "low", "--assets": "../home/assets.yaml" }),
    oracleExitCode: 3,
  }),
  beside("two rounds under a wider host cap", [bind(), ...rounds(2)], {
    files: {
      "assets.yaml": assets.replace("preferences:\n", "preferences:\n  review: {max_rounds: 5}\n"),
    },
  }),
  beside("two rounds under a wider policy", [bind(), ...rounds(2)], {
    policy: 'Review-options: {"max_rounds": 5}',
  }),
  ...ROWS.flatMap(([name, rows]) => [beside(name, rows), implementer(name, rows)]),
  beside("old rows with --full", [bind()], { args: [...flags(), "--full"] }),
  beside("old rows with --repo-dir", [bind()], { args: flags({ "--repo-dir": "." }) }),
  beside("old rows under the cap", [bind(), ...rounds(2)]),
  beside("another repository's bare row", [bind({ repo: "s" })]),
  beside("the old row's encoded turn as this turn", [bind({ worker_run: turn })], {
    args: flags({ "--worker-run": turn }),
  }),
  beside("an encoded exact turn on a round beside old rows", [
    bind(),
    ...rounds(1).map((row) => ({ ...row, worker_run: turn, exact_run: true })),
  ]),
  beside("one round at a policy cap of one", [bind(), ...rounds(1)], {
    policy: 'Review-options: {"max_rounds": 1}',
  }),
  // Without an old row a parent link changes nothing.
  beside("a parent link without old rows", [old("select", { ref: "#99", amends: "f".repeat(64) })]),
  beside("old rows replayed", [bind()], { before: flags() }),
  beside("old rows without settings", [bind()], {
    args: flags({ "--provider": null, "--model": null, "--effort": null, "--service-tier": null }),
  }),
  // Real shapes that could count toward a cap or an identity hold.
  beside("many old reviewer binds", [...many(6), ...rounds(2)]),
  beside("many old attempts of an implementer role", [
    ...many(4).map((row) => ({ ...row, role: "implementer", cycle: "c1" })),
    ...rounds(2),
  ]),
  beside("old rows without run or turn", [bind({ run_id: undefined, worker_run: undefined })]),
  beside("old rows written after the receipt", [bind({ ts: "2026-03-02T11:30:00+00:00" })]),
  beside("old rows of another host and worker", [bind({ host_id: "x", worker: "w-9" })]),
  beside("an old row and a gate on the bare number", [
    bind(),
    { event: "gate", repo: "r", ref: "#12", gate: "dispatch-check", state: "held", ts: NOW },
  ]),
  beside("old rows of a repository named apart from its remote", [], {
    repoName: "zeta",
    ledger: lines(receipt({ repo: "zeta" }), bind({ repo: "zeta" })),
  }),
  beside("old rows of a repository renamed since", [bind()], {
    history: ["former"],
  }),
  beside("old rows of a checkout with a second remote", [bind()], {
    prepare: ({ git }) => void git("remote", "add", "fork", "https://github.com/p/r.git"),
  }),
];

const deferred = (name: string, rows: Fields[], spec: Partial<Case> = {}): Case =>
  beside(name, rows, { defers: true, ...spec });
const prefs = (review: string): Partial<Case> => ({
  files: {
    "assets.yaml": assets.replace("preferences:\n", `preferences:\n  review: ${review}\n`),
  },
});
const wide = { policy: 'Review-options: {"max_rounds": 5}' };

// Python's row digest: sorted keys, compact.
const digest = (row: Fields): string =>
  createHash("sha256")
    .update(JSON.stringify(JSON.parse(JSON.stringify(row)), Object.keys(row).sort()))
    .digest("hex");
const flat = bind({ ref_identity: undefined, score_breakdown: undefined, candidates: undefined });
const linked = ["amends", "amendment_of", "parent_digest", "parent_row_id"].flatMap((field) =>
  ["#99", ""].map((label) =>
    deferred(
      `a "${label}" row whose ${field} is an old row`,
      [flat, old("select", { ref: label, [field]: digest(flat), pinned: true }), ...rounds(1)],
      { oracleOutput: HELD },
    ),
  ),
);

const spent: Case[] = [bind(), old("complete"), old("escalate")].map((row, at) =>
  deferred(`the host's cap under a wider policy ${at}`, [row, ...rounds(3)], {
    ...wide,
    oracleOutput: HELD,
  }),
);

const limits: Case[] = [
  // Python answers ok: the engine does not tell an integer cap above 3 from a float.
  deferred("three rounds under a wider host cap", [bind(), ...rounds(3)], prefs("{max_rounds: 5}")),
  deferred("the implementer's host cap", [bind(), ...rounds(3)], {
    ...wide,
    ledger: lines(receipt({ role: "implementer" }), bind(), ...rounds(3)),
    refused: true,
  }),
  deferred("a host cap of two", [bind(), ...rounds(2)], {
    ...prefs("{max_rounds: 2}"),
    refused: true,
  }),
  deferred("an invalid host cap of zero", [bind(), ...rounds(3)], {
    ...prefs("{max_rounds: 0}"),
    ...wide,
    refused: true,
  }),
  deferred("an invalid float host cap", [bind(), ...rounds(3)], {
    ...prefs("{max_rounds: 5.0}"),
    ...wide,
    refused: true,
  }),
  deferred("another repository's rounds up to the host cap", [
    bind(),
    ...rounds(3).map((row) => ({ ...row, repo: "s", ref: "#12", ref_identity: undefined })),
  ]),
];

const doubts: Case[] = [
  ...spent,
  ...limits,
  ...linked,
  deferred("at the cap", [bind(), ...rounds(3)]),
  deferred("an old round", [old("review-round", { round: 1, outcome: "findings" }), ...rounds(1)]),
  deferred("an old cap", [old("review-cap", { decision: "final-review" })]),
  deferred("an old implementation", [old("implementation")]),
  deferred("an old failure", [old("failure")]),
  deferred("a zero-padded number", [bind({ ref: "#012" })]),
  deferred("a label without the hash", [bind({ ref: "12" })]),
  deferred("a PR label", [bind({ ref: "PR-12" })]),
  deferred("an identity of its own", [bind({ ref_identity: { ...identity, item_id: "13" } })]),
  deferred("a null identity", [bind({ ref_identity: null })]),
  deferred("a shadow mark", [bind({ ref_shadow: [] })]),
  deferred("a pinned row", [bind({ pinned: true })]),
  deferred("a blocking row", [bind({ blocking: true })]),
  deferred("a parent link", [bind({ amends: "x" })]),
  deferred("linked issues", [bind({ linked_issues: ["#3"] })]),
  deferred("a range", [bind({ base: "a".repeat(40) })]),
  deferred("the receipt's run", [bind({ run_id: "sel-1", event: "dispatch-check" })]),
  deferred("legacy item refs", [bind()], {
    files: {
      "assets.yaml": assets.replace(
        "preferences:\n",
        "preferences:\n  review:\n    legacy_item_refs: {}\n",
      ),
    },
  }),
  deferred("a final review", [bind()], { args: [...flags(), "--final-review"] }),
  deferred("beside an identity correction", [
    bind(),
    { event: "identity-correction", repo: "r", ref: "x" },
  ]),
  deferred("a ref of 64 characters", [], {
    args: flags({ "--ref": `github.com/o/${"r".repeat(48)}#12` }),
    ledger: lines(
      receipt({
        ref: `github.com-o-${"r".repeat(48)}#12`.slice(0, 64),
        ref_identity: {
          ...identity,
          repo_path: `o/${"r".repeat(48)}`,
          proof: { fetch: `github.com/o/${"r".repeat(48)}` },
        },
      }),
      bind(),
    ),
    remote: `https://github.com/o/${"r".repeat(48)}.git`,
  }),
];

const issue: Case[] = [
  `https://github.com/o/r/issues/12`,
  "o/r#12",
  `https://github.com/o/r/pull/12`,
].map((spelled): Case => {
  const held = spelled.includes("/pull/")
    ? { ...identity, proof: { fetch: "github.com/o/r", route: "pull" } }
    : spelled.includes("/issues/")
      ? { ...identity, kind: "issue", proof: { fetch: "github.com/o/r", route: "issues" } }
      : identity;
  return {
    name: `old rows beside ${spelled}`,
    args: flags({ "--ref": spelled }),
    ledger: lines(receipt({ ref: cleanRef(spelled), ref_identity: held }), bind()),
  };
});

await runCases([...answered, ...doubts, ...issue, { name: `${ref} without old rows` }]);
