// `--repo-name` on `dispatch-check --selection`: the engine against `orch.py` for a shorthand
// receipt named by its own repository and for a pull request named by another one, and a defer for
// the rest.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { pythonRegex } from "../parity/regex.ts";
import { cleanRef } from "../projection/clean-ref.ts";
import {
  assets,
  flags,
  identity,
  lines,
  receipt,
  ref,
  pull,
  rounds,
  runCases,
  shasOf,
  type Case,
  type Fields,
} from "./verdict-harness.process.test.ts";

/** The checkout of another repository with its own remote. */
const foreign = { repoName: "s", remote: "https://github.com/o/s.git" };

const unverified = {
  version: 1,
  kind: "unverified",
  item_kind: "unknown",
  item_id: "12",
  claim: "",
};
const short = receipt({ ref: "#12", exact_shorthand: true, ref_identity: unverified });
const named = (name: string, over: Record<string, string | null> = {}): string[] =>
  flags({ "--ref": "#12", "--repo-name": name, ...over });
const bare = (over: Fields = {}): Fields =>
  receipt({
    event: "select",
    ref: "#12",
    ref_identity: undefined,
    run_id: "old-1",
    worker_run: "turn-1",
    ...over,
  });
const shorthand = (name: string, spec: Partial<Case> = {}): Case => ({
  name: `shorthand ${name}`,
  args: named("r"),
  ledger: lines(short),
  ...spec,
});

const aliasOld = assets.replace(
  "preferences:\n",
  "preferences:\n  ledger:\n    repo_aliases:\n      old: r\n",
);
const elsewhere: [string, Partial<Case>][] = [
  ["a renamed checkout", { history: ["former"] }],
  [
    "a second remote",
    { prepare: ({ git }) => void git("remote", "add", "fork", "https://github.com/p/r.git") },
  ],
  ["configured aliases", { files: { "assets.yaml": aliasOld } }],
];
const own: Case[] = [
  ...elsewhere.map(([name, spec]) => shorthand(`named in ${name}`, spec)),
  shorthand("named by an alias", { args: named("old"), files: { "assets.yaml": aliasOld } }),
  shorthand("named by an alias from another checkout", {
    ...foreign,
    args: named("old"),
    files: { "assets.yaml": aliasOld },
  }),
  shorthand("named in a checkout that once had another name", {
    ...foreign,
    history: ["r"],
  }),
  shorthand("named by its repository"),
  shorthand("named from another checkout", foreign),
  shorthand("named from another checkout with --repo-dir", {
    ...foreign,
    args: named("r", { "--repo-dir": "." }),
  }),
  shorthand("implementer named from another checkout", {
    ...foreign,
    ledger: lines({ ...short, role: "implementer" }),
  }),
  shorthand("named beside work rows", { ledger: lines(short, bare()) }),
  shorthand("named beside work rows from another checkout", {
    ...foreign,
    ledger: lines(short, bare()),
  }),
  shorthand("named beside an unrelated implementation", {
    ledger: lines(short, bare({ event: "implementation", ref: "#99" })),
  }),
  shorthand("named beside an unrelated implementation from another checkout", {
    ...foreign,
    ledger: lines(short, bare({ event: "implementation", ref: "#99" })),
  }),
  shorthand("named beside another repository's unrelated implementation", {
    ledger: lines(short, bare({ event: "implementation", repo: "q", ref: "#99" })),
  }),
  shorthand("named beside another repository's unrelated implementation from another checkout", {
    ...foreign,
    ledger: lines(short, bare({ event: "implementation", repo: "q", ref: "#99" })),
  }),
  shorthand("implementer named beside an unrelated implementation", {
    ledger: lines(
      { ...short, role: "implementer" },
      bare({ event: "implementation", repo: "q", ref: "#99" }),
    ),
  }),
  shorthand("orchestrator named beside an unrelated implementation", {
    ledger: lines(
      {
        ...short,
        role: "orchestrator",
        complexity: null,
        risk: null,
        rubric: {
          size: 1,
          uncertainty: 1,
          deps: 1,
          consequences: 1,
          verification: 1,
          coordination: 1,
        },
      },
      bare({ event: "implementation", repo: "q", ref: "#99" }),
    ),
  }),
  shorthand("named with a mismatched --ref", { args: named("r", { "--ref": "#13" }) }),
];

const shorthandDoubts: Case[] = [
  // Python adds `advisory: unresolved input; ...` under --full.
  shorthand("named with --full", { args: [...named("r"), "--full"], defers: true }),
  shorthand("without --repo-name and with --full", {
    args: [...flags({ "--ref": "#12" }), "--full"],
    defers: true,
  }),
  // The checkout's history proves no foreign row for a named project.
  shorthand("named beside another repository's work row", {
    ledger: lines(short, bare({ repo: "q", run_id: "old-2" })),
    defers: true,
  }),
  shorthand("named by another repository", { args: named("zzz"), defers: true, refused: true }),
  shorthand("named by another repository beside pull rounds", {
    args: named("zzz"),
    ledger: lines(short, ...rounds(3)),
    defers: true,
    refused: true,
  }),
  shorthand("named by a path", { args: named("o/r"), defers: true }),
  // Python holds on the observation's identity; the receipt is not answered natively.
  {
    name: "a pull request named by its repository beside an unverified observation",
    args: flags({ "--repo-name": "r" }),
    ledger: lines(receipt(), ...rounds(3), {
      event: "friction",
      repo: "r",
      ref: "#12",
      ref_identity: unverified,
      ts: "2026-03-01T13:00:00+00:00",
    }),
    policy: 'Review-options: {"max_rounds":4,"round_counting":"review"}',
    defers: true,
    refused: true,
  },
  shorthand("named beside an unverified observation", {
    ledger: lines(short, {
      event: "friction",
      repo: "r",
      ref: "#12",
      ref_identity: unverified,
      ts: "2026-03-01T13:00:00+00:00",
    }),
  }),
  {
    name: "a pull request named by its repository beside the skill's own unverified friction",
    args: flags({ "--repo-name": "r" }),
    ledger: lines(receipt(), {
      event: "friction",
      component: "skill:agent-orchestration",
      repo: "r",
      ref: "#12",
      ref_identity: unverified,
      ts: "2026-03-01T13:00:00+00:00",
    }),
  },
  shorthand("named beside a round", {
    ledger: lines(short, ...rounds(3).map((row) => ({ ...row, ref: "#12" }))),
    defers: true,
  }),
  shorthand("named beside another repository's round", {
    ...foreign,
    ledger: lines(short, { ...rounds(1)[0], repo: "s", ref: "#12", ref_identity: undefined }),
    defers: true,
  }),
  shorthand("named beside an implementation naming the requested item", {
    ledger: lines(short, bare({ event: "implementation", ref: "#12" })),
    defers: true,
    strictState: true,
  }),
  shorthand("named beside another repository's implementation naming the requested item", {
    ledger: lines(short, bare({ event: "implementation", repo: "q", ref: "plan:work-12" })),
    defers: true,
    strictState: true,
  }),
];

const HOLD = pythonRegex("name the canonical project");
const url = "https://github.com/o/r/pull/12";
const other = (over: Record<string, string | null> = {}): string[] =>
  flags({ "--repo-name": "zzz", ...over });
const work = (over: Fields = {}): Fields =>
  receipt({ event: "select", run_id: "old-1", worker_run: "turn-1", ...over });
const held = (name: string, spec: Partial<Case> = {}): Case => ({
  name: `pull request ${name}`,
  args: other(),
  oracleOutput: HOLD,
  ...spec,
});

const holds: Case[] = [
  ...elsewhere.slice(0, 2).map(([name, spec]) => held(`in ${name}`, spec)),
  held("named by a former name of the checkout", { history: ["zzz"] }),
  held("beside another project's ledger row", {
    ledger: lines(receipt(), work({ repo: "zzz", ref: "item-9", ref_identity: undefined })),
  }),
  held("named by another repository"),
  held("implementer named by another repository", {
    ledger: lines(receipt({ role: "implementer" })),
  }),
  held("beside its own rows and rounds", { ledger: lines(receipt(), work(), ...rounds(5)) }),
  held("beside another item's rows", {
    ledger: lines(receipt(), work({ repo: "zzz", ref: "item-1", ref_identity: undefined })),
  }),
  held("beside a gate and a skill friction", {
    ledger: lines(
      receipt(),
      { event: "gate", repo: "r", ref, gate: "other", state: "held" },
      { event: "friction", repo: "r", ref, component: "skill:agent-orchestration" },
    ),
  }),
  held("without settings", {
    args: other({
      "--provider": null,
      "--model": null,
      "--effort": null,
      "--service-tier": null,
      "--worker-run": null,
    }),
  }),
  held("with --full", { args: [...other(), "--full"] }),
  held("by its pull URL", {
    args: other({ "--ref": url }),
    ledger: lines(
      receipt({
        ref: cleanRef(url),
        ref_identity: { ...identity, proof: { fetch: "github.com/o/r", route: "pull" } },
      }),
    ),
  }),
];

const doubt = (name: string, spec: Partial<Case> = {}): Case => ({
  name: `pull request ${name}`,
  args: other(),
  defers: true,
  ...spec,
});
const holdDoubts: Case[] = [
  doubt("with configured aliases", { files: { "assets.yaml": aliasOld } }),
  doubt("named by a path", { args: other({ "--repo-name": "o/r" }) }),
  doubt("named in upper case", { args: other({ "--repo-name": "R" }) }),
  doubt("of a ref of 64 characters", {
    args: other({ "--ref": `github.com/o/${"r".repeat(48)}#12` }),
    remote: `https://github.com/o/${"r".repeat(48)}.git`,
    ledger: lines(
      receipt({
        ref: `github.com-o-${"r".repeat(48)}#12`.slice(0, 64),
        ref_identity: {
          ...identity,
          repo_path: `o/${"r".repeat(48)}`,
          proof: { fetch: `github.com/o/${"r".repeat(48)}` },
        },
      }),
    ),
  }),
  // Python lists only a declared `Repo-name` as verified, not one read from the remote.
  doubt("in a checkout without a Repo-name", {
    prepare: ({ work: top }) => writeFileSync(join(top, "AGENTS.md"), "## Orchestration\n"),
  }),
  doubt("from a directory declaring another name", {
    cwd: "sub",
    prepare: ({ work: top }) => {
      mkdirSync(join(top, "sub"), { recursive: true });
      writeFileSync(join(top, "sub/AGENTS.md"), "## Orchestration\n\n- Repo-name: zeta\n");
    },
  }),
  doubt("from a directory without a policy", { cwd: "sub" }),
  doubt("beside a local plan's implementation and round", {
    ledger: lines(
      receipt(),
      ...["implementation", "review-round"].map((event) => ({
        event,
        repo: "r",
        ref: "plan:work",
        run_id: "plan-1",
        base: "a".repeat(40),
        head: "b".repeat(40),
        ts: "2026-03-01T11:00:00+00:00",
      })),
    ),
  }),
  doubt("from another checkout", foreign),
  doubt("by the checkout's name from another checkout", {
    ...foreign,
    args: other({ "--repo-name": "s" }),
  }),
  doubt("with --repo-dir", { args: other({ "--repo-dir": "." }) }),
  doubt("with --ledger", { args: other({ "--ledger": "ledger.jsonl" }) }),
  doubt("with --catalog", { args: other({ "--catalog": "catalog.yaml" }) }),
  doubt("of a final review", { args: [...other(), "--final-review"] }),
  doubt("without its receipt", { ledger: "" }),
  ...(
    [
      ["another repository's row of the item", work({ repo: "q" })],
      ["a row of the requested repository", work({ repo: "zzz" })],
      ["an old bare row", work({ ref: "#12", ref_identity: undefined })],
      ["a review cap", work({ event: "review-cap", decision: "final-review" })],
      ["an implementation", work({ event: "implementation" })],
      ["a pinned row", work({ pinned: true })],
      ["a shadow mark", work({ ref_shadow: [] })],
      ["a parent link", work({ amends: "x" })],
      ["linked issues", work({ ref: "#99", linked_issues: ["github.com/o/r#12"] })],
      ["an identity correction", { event: "identity-correction", repo: "r", ref: "x" }],
      ["a plan", { event: "plan", repo: "r", ref: "plan:x" }],
    ] as [string, Fields][]
  ).map(([name, row]) => doubt(`beside ${name}`, { ledger: lines(receipt(), row) })),
];

// Python asks its identity admission before it reads the receipt whenever --repo-name is given, so a
// matching name does not settle the answer: a final review's range retry, or a non-final ok beside
// a local plan's implementation, would pass a hold.
const range = shasOf();
const plan: Fields[] = ["implementation", "review-round"].map((event) => ({
  event,
  repo: "r",
  ref: "plan:work",
  run_id: "plan-1",
  ...range,
  ts: "2026-03-01T11:00:00+00:00",
}));
const otherRounds = (name: string): Fields[] =>
  rounds(3).map((row) => ({ ...row, repo: "s", ref: name, ref_identity: undefined }));
const implementer = receipt({ role: "implementer" });
const shortImplementer = { ...short, role: "implementer" };
const final = (name: string): string[] => [
  ...flags({ "--ref": name, "--repo-name": "r", "--base": range.base, "--head": range.head }),
  "--final-review",
];
const beside = (name: string, spec: Partial<Case> & { args: string[] }): Case => ({
  name,
  defers: true,
  oracleOutput: pythonRegex("action: hold review"),
  prepare: (repo) => void pull(repo),
  ...spec,
});
const matching: Case[] = [
  beside("final review of a shorthand implementer beside another repository's rounds", {
    args: final("#12"),
    ledger: lines(shortImplementer, ...rounds(3).map((row) => ({ ...row, repo: "s" }))),
  }),
  beside("final review of a shorthand implementer beside a local plan", {
    args: final("#12"),
    ledger: lines(shortImplementer, ...plan),
  }),
  beside("final review of a pull implementer beside another repository's rounds", {
    args: final(ref),
    ledger: lines(implementer, ...otherRounds(ref)),
  }),
  beside("final review of a pull implementer beside a local plan", {
    args: final(ref),
    ledger: lines(implementer, ...plan),
  }),
  beside("final review under another ref beside another repository's rounds", {
    args: final("github.com/o/r#13"),
    ledger: lines(implementer, ...otherRounds("github.com/o/r#13")),
  }),
  ...(["implementer", "reviewer"] as const).map((role) =>
    beside(`a pull ${role} beside a local plan`, {
      args: flags({ "--repo-name": "r" }),
      ledger: lines(receipt({ role }), ...plan),
    }),
  ),
  shorthand("named beside an unrelated historical local plan", {
    ledger: lines(
      short,
      ...plan.map((row) => ({ ...row, base: "1".repeat(40), head: "2".repeat(40) })),
    ),
    prepare: (repo) => void pull(repo),
  }),
  shorthand(
    "named beside another repository's unrelated historical local plan from another checkout",
    {
      ...foreign,
      ledger: lines(
        short,
        ...plan.map((row) => ({ ...row, repo: "q", base: "1".repeat(40), head: "2".repeat(40) })),
      ),
      prepare: (repo) => void pull(repo),
    },
  ),
  beside("shorthand reviewer named beside an overlapping local plan", {
    args: named("r"),
    ledger: lines(short, ...plan),
    strictState: true,
    oracleExitCode: 3,
  }),
  beside(
    "shorthand reviewer named beside another repository's overlapping local plan from another checkout",
    {
      ...foreign,
      args: named("r"),
      ledger: lines(short, ...plan.map((row) => ({ ...row, repo: "q" }))),
      strictState: true,
      oracleExitCode: 3,
    },
  ),
  beside("shorthand reviewer named with mismatched --ref beside an overlapping local plan", {
    args: named("r", { "--ref": "#13" }),
    ledger: lines(short, ...plan),
    strictState: true,
    oracleExitCode: 3,
  }),
  shorthand("named beside an implementation on the checkout base", {
    ledger: lines(short, ...plan.slice(0, 1)),
    prepare: (repo) => void pull(repo),
    defers: true,
    strictState: true,
  }),
  shorthand("named with --final-review beside an unrelated implementation", {
    args: final("#12"),
    ledger: lines(short, bare({ event: "implementation", ref: "#99" })),
    prepare: (repo) => void pull(repo),
    defers: true,
    strictState: true,
  }),
];

// Python refuses a bare number that select did not mark, whatever repository is named. The engine
// reads the marker into the receipt, so a named repository must not carry it to an answer.
const unmarked: Case[] = ["reviewer", "implementer", "orchestrator"].flatMap((role) =>
  [{}, foreign].map((checkout, index) => ({
    name: `unmarked bare number ${role} named ${index === 0 ? "in its" : "from another"} checkout`,
    args: named("r", { "--ref": "12" }),
    ledger: lines(receipt({ role, ref: "12", ref_identity: unverified })),
    defers: true,
    oracleOutput: pythonRegex("pass the same --ref used for select"),
    ...checkout,
  })),
);

const finalCap = (over: Fields = {}): Fields => ({
  event: "review-cap",
  repo: "r",
  ref: cleanRef(ref),
  decision: "final-review",
  ts: "2026-03-02T10:00:00+00:00",
  ...range,
  cycle: "c".repeat(32),
  ref_identity: identity,
  host_id: "h",
  skill_version: "1.0.0",
  idempotency_key: "1".repeat(32),
  ...over,
});
const finalReceipt = (over: Fields = {}): Fields =>
  receipt({ ...range, review_families: ["claude"], ...over });
const finalFor = (label: string, id: Fields, extra: Fields[] = [], rOver: Fields = {}): string =>
  lines(
    finalReceipt({ ref: cleanRef(label), ref_identity: id, ...rOver }),
    ...rounds(3).map((row) => ({ ...row, ref: cleanRef(label), ref_identity: id })),
    finalCap({ ref: cleanRef(label), ref_identity: id }),
    ...extra,
  );
const finalCase = (name: string, spec: Partial<Case> = {}): Case => ({
  name: `final review ${name}`,
  args: final(ref),
  ledger: finalFor(ref, identity),
  prepare: (repo) => void pull(repo),
  ...spec,
});
const urlId = { ...identity, proof: { fetch: "github.com/o/r", route: "pull" } };
const localId = { version: 1, kind: "local", namespace: "r", local_id: "item-12" };
const boundFinal = {
  ...receipt({ event: "select", ts: "2026-03-02T11:30:00+00:00", worker_run: "run-1" }),
  exact_run: true,
  provider: "claude",
  model: "claude-opus-5-5",
  effort: "high",
  requested: "claude:claude-opus-5-5@high",
  ...range,
};
const otherProof = { ...identity, repo_path: "o/s", proof: { fetch: "github.com/o/s" } };
const obsJson = JSON.stringify({
  structuredContent: {
    childRunId: "run-1",
    childThreadId: "observed-worker",
    modelSelection: {
      providerInstanceId: "claude",
      model: "claude-opus-5-5",
      options: [
        { id: "effort", value: "high" },
        { id: "fastMode", value: false },
      ],
    },
  },
});
const rangeArgs = (over: Record<string, string | null>): string[] => [
  ...flags({ "--base": range.base, "--head": range.head, ...over }),
  "--final-review",
];

const matchingFinal: Case[] = [
  finalCase("named by its repository"),
  finalCase("named by an alias", {
    args: rangeArgs({ "--repo-name": "old" }),
    files: { "assets.yaml": aliasOld },
  }),
  finalCase("named by its repository with --repo-dir", {
    args: [...final(ref), "--repo-dir", "."],
  }),
  finalCase("named by its repository by pull URL", {
    args: final(url),
    ledger: finalFor(url, urlId),
  }),
  finalCase("named by its repository replaying a claimed slot", {
    ledger: lines(
      finalReceipt(),
      ...rounds(3),
      finalCap({ worker_run: "run-1", selection: "sel-1", exact_run: true }),
      boundFinal,
    ),
  }),
  finalCase("named by its repository when another turn claimed the slot", {
    ledger: lines(
      finalReceipt(),
      ...rounds(3),
      finalCap({ worker_run: "other-run", selection: "sel-0", exact_run: true }),
    ),
  }),
  finalCase("named by its repository beside an unrelated historical local plan", {
    ledger: finalFor(
      ref,
      identity,
      plan.map((row) => ({ ...row, base: "1".repeat(40), head: "2".repeat(40) })),
    ),
  }),
  finalCase("named by its repository beside another repository's proven round", {
    ledger: finalFor(ref, identity, [
      {
        ...rounds(1)[0],
        repo: "s",
        ref: "github.com/o/s#12",
        run_id: "other-round-1",
        ref_identity: otherProof,
      },
    ]),
  }),
  finalCase("of a local ref named by its repository", {
    args: final("item-12"),
    ledger: finalFor("item-12", localId),
  }),
  finalCase("named by its repository with --observed file and --worker-run", {
    args: [
      ...rangeArgs({
        "--repo-name": "r",
        "--provider": null,
        "--model": null,
        "--effort": null,
        "--service-tier": null,
        "--harness": "t3",
      }),
      "--observed",
      "observed.json",
    ],
    files: { "ledger.jsonl.gates.json": "{}" },
    prepare(repo) {
      pull(repo);
      writeFileSync(join(repo.work, "observed.json"), obsJson);
    },
  }),
  // Cleanly deferred matching --repo-name + --final-review cases (zero writes).
  finalCase("named from another checkout", { ...foreign, defers: true }),
  finalCase("of a local ref named from another checkout", {
    ...foreign,
    args: final("item-12"),
    ledger: finalFor("item-12", localId),
    defers: true,
  }),
  finalCase("named with missing range flags (range-retry)", {
    args: [...flags({ "--repo-name": "r" }), "--final-review"],
    defers: true,
    oracleOutput: pythonRegex("run orch\\.py dispatch-check .*--final-review --base"),
    oracleExitCode: 1,
  }),
  finalCase("of an implementer receipt named by its repository (range-retry)", {
    ledger: lines(implementer),
    defers: true,
    oracleOutput: pythonRegex("run orch\\.py dispatch-check --ref"),
    oracleExitCode: 1,
  }),
  finalCase("of a shorthand receipt named by its repository", {
    args: final("#12"),
    ledger: finalFor("#12", unverified, [], { exact_shorthand: true }),
    defers: true,
  }),
  finalCase("of a shorthand receipt named with --full", {
    args: [...final("#12"), "--full"],
    ledger: finalFor("#12", unverified, [], { exact_shorthand: true }),
    defers: true,
  }),
  beside("final review named by its repository beside an overlapping local plan", {
    args: final(ref),
    ledger: finalFor(ref, identity, plan),
    strictState: true,
    oracleExitCode: 3,
  }),
  finalCase("named by its repository beside shadowed history", {
    ledger: finalFor(ref, identity, [
      { ...rounds(1)[0], repo: "s", ref: "#12", run_id: "other-round-1", ref_identity: unverified },
    ]),
    defers: true,
  }),
  finalCase("named without its receipt", { ledger: "", defers: true }),
  finalCase("of an unmarked bare number named by its repository", {
    args: final("12"),
    ledger: lines(finalReceipt({ ref: "12", ref_identity: unverified })),
    defers: true,
  }),
  finalCase("with a non-ASCII --repo-name", {
    args: rangeArgs({ "--repo-name": "r\u00e9po" }),
    defers: true,
  }),
];

await runCases([
  ...own,
  ...shorthandDoubts,
  ...holds,
  ...holdDoubts,
  ...matching,
  ...unmarked,
  ...matchingFinal,
]);
