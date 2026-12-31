import { chmodSync, cpSync, mkdirSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { cleanRef } from "../projection/clean-ref.ts";
import {
  assets,
  flags,
  identity,
  lines,
  paused,
  receipt,
  ref,
  rounds,
  runCases,
  type Case,
  type Checkout,
} from "./verdict-harness.process.test.ts";

// `dispatch.verify: off`, orchestrator receipts without shorthand, and literal or indirect paths:
// the engine against `orch.py`.
const catalog = new URL("../../../skills/agent-orchestration/catalog.yaml", import.meta.url)
  .pathname;
const off = assets.replace("never", "never\n  dispatch:\n    verify: off");
const offAssets = { "assets.yaml": off };
const unchecked = { "--provider": null, "--model": null, "--effort": null, "--service-tier": null };

/** Rows of other turns: a percent-encoded exact one beside old ones without the marker. */
const turns = [
  { run_id: "sel-old", worker_run: "run-9" },
  { run_id: "sel-new", worker_run: "run%2D2", exact_run: true },
  { run_id: "sel-mixed", worker_run: "run-%31" },
].map((row) => ({
  event: "select",
  ts: "2026-03-01T10:00:00+00:00",
  repo: "r",
  ref: "other-item",
  role: "implementer",
  ...row,
}));

const item = "item-7";
const local = { version: 1, kind: "local", namespace: "r", local_id: item };
const orchestrator = receipt({
  ref: item,
  role: "orchestrator",
  complexity: null,
  risk: null,
  rubric: { size: 1, uncertainty: 1, deps: 1, consequences: 1, verification: 1, coordination: 1 },
  ref_identity: local,
});
const own = lines(orchestrator);
const onItem = (over: Record<string, string | null> = {}): string[] =>
  flags({ "--ref": item, ...over });

const observed = JSON.stringify({
  childRunId: "run-1",
  childThreadId: "worker-1",
  providerInstanceId: "claude",
  model: "claude-opus-5-5",
  options: [{ id: "effort", value: "low" }],
});
const fromFile = { ...unchecked, "--worker-run": null, "--observed": "../home/observed.json" };
const expected = (over: Record<string, string> = {}): string[] =>
  Object.entries({
    "--ref": item,
    "--expected": "claude:claude-opus-5-5@high",
    "--now": "2026-03-02T12:00:00+00:00",
    ...over,
  }).flat();

const gates = (key: string): string =>
  JSON.stringify({
    [`dispatch-check:${key}`]: {
      gate: "dispatch-check",
      ref: key,
      reason: "settings-mismatch",
      inputs: null,
      grants: {},
      retry_after: null,
      followups: [],
    },
  });
const shorthand = {
  ...orchestrator,
  ref: "#12",
  exact_shorthand: true,
  ref_identity: { version: 1, kind: "unverified", item_kind: "unknown", item_id: "12", claim: "" },
};
const correction = {
  event: "identity-correction",
  ts: "2026-03-01T10:00:00+00:00",
  repo: "r",
  ref: item,
};

const verificationCases: Case[] = [
  { name: "off records an unverified binding", files: offAssets },
  {
    name: "off ignores settings that differ",
    files: offAssets,
    args: flags({ "--model": "other", "--effort": "low", "--service-tier": "fast" }),
  },
  { name: "off without settings", files: offAssets, args: flags(unchecked) },
  {
    name: "off records the executed model",
    files: offAssets,
    args: flags({ "--executed-model": "claude-opus-5-5-20260101" }),
  },
  { name: "off ignores another role", files: offAssets, args: flags({ "--role": "implementer" }) },
  {
    name: "off beside a fast receipt",
    files: offAssets,
    ledger: lines(receipt({ service_tier: "fast" })),
  },
  {
    name: "off implementer beside encoded exact turns and old ones",
    files: offAssets,
    ledger: lines(receipt({ role: "implementer" }), ...turns),
  },
  {
    name: "off without a turn",
    files: offAssets,
    args: flags({ "--worker-run": null }),
    defers: true,
  },
  { name: "off replays its binding", files: offAssets, before: flags() },
  {
    name: "off reads the turn of an observation",
    files: { ...offAssets, "observed.json": observed },
    args: [...flags(fromFile), "--harness", "t3"],
  },
  {
    name: "off refuses an unreadable observation",
    files: offAssets,
    args: flags(fromFile),
    refused: true,
  },
  {
    name: "off refuses an observation beside settings",
    files: { ...offAssets, "observed.json": observed },
    args: flags({ "--observed": "../home/observed.json" }),
  },
  { name: "off keeps the review cap", files: offAssets, ledger: lines(receipt(), ...rounds(3)) },
  {
    name: "off with an avoided model",
    files: {
      "assets.yaml": off.replace("verify: off", "verify: off\n  models:\n    avoid: [x]"),
    },
    defers: true,
  },
  {
    name: "off with a held dispatch",
    files: {
      ...offAssets,
      "ledger.jsonl.gates.json": gates("r/github.com/o/r#12"),
    },
    oracleExitCode: 0,
  },
  {
    name: "off beside another held dispatch",
    files: { ...offAssets, "ledger.jsonl.gates.json": gates("r/item-000000000000000000000000") },
  },
  {
    name: "off with an empty gate index",
    files: { ...offAssets, "ledger.jsonl.gates.json": "{}" },
  },
  {
    name: "off shorthand orchestrator",
    files: offAssets,
    ledger: lines(shorthand),
    args: flags({ "--ref": "#12" }),
  },
  {
    name: "off expected beside another held dispatch",
    files: { ...offAssets, "ledger.jsonl.gates.json": gates("r/item-000000000000000000000000") },
    ledger: "",
    args: expected(),
  },
  {
    name: "off expected with its own held dispatch",
    files: { ...offAssets, "ledger.jsonl.gates.json": gates("r/item-c39b2b45f65f6a534ee3dfd4") },
    ledger: "",
    args: expected(),
    oracleExitCode: 0,
  },
  {
    name: "off expected at the review cap",
    files: offAssets,
    ledger: lines(...rounds(3)),
    args: expected({ "--ref": ref, "--role": "reviewer" }),
  },
  {
    name: "off expected beside a read-only ledger",
    files: offAssets,
    ledger: "",
    prepare: ({ work }) => chmodSync(join(work, "../home/ledger.jsonl"), 0o444),
    args: expected(),
  },
  { name: "off expected", files: offAssets, ledger: "", args: expected() },
  {
    name: "off expected of a pull request",
    files: offAssets,
    ledger: "",
    args: expected({ "--ref": ref, "--role": "reviewer" }),
  },
  {
    name: "off expected reads neither the rung nor the observation",
    files: offAssets,
    ledger: "",
    args: expected({ "--expected": "nonsense", "--observed": "missing.json" }),
  },
  {
    name: "off expected orchestrator",
    files: offAssets,
    ledger: "",
    args: expected({ "--role": "orchestrator", "--worker-run": "run-1" }),
  },
];

const orchestratorCases: Case[] = [
  { name: "orchestrator binds a turn", ledger: own, args: onItem() },
  {
    name: "orchestrator beside encoded exact turns and old ones",
    ledger: lines(orchestrator, ...turns),
    args: onItem(),
  },
  {
    name: "orchestrator with verification off",
    files: offAssets,
    ledger: own,
    args: onItem(),
  },
  { name: "orchestrator replays its binding", ledger: own, before: onItem(), args: onItem() },
  {
    name: "orchestrator replay of another turn",
    ledger: own,
    before: onItem(),
    args: onItem({ "--worker-run": "run-2" }),
    defers: true,
  },
  { name: "orchestrator without a turn", ledger: own, args: onItem({ "--worker-run": null }) },
  { name: "orchestrator unverified settings", ledger: own, args: onItem(unchecked) },
  {
    name: "orchestrator named as its role",
    ledger: own,
    args: onItem({ "--role": "orchestrator", "--complexity": "standard" }),
  },
  {
    name: "orchestrator named as another role",
    ledger: own,
    args: onItem({ "--role": "reviewer" }),
  },
  {
    name: "orchestrator of a pull request has no review cap",
    ledger: lines({ ...orchestrator, ref: cleanRef(ref), ref_identity: identity }, ...rounds(4)),
  },
  {
    name: "orchestrator named by its repository",
    ledger: own,
    args: onItem({ "--repo-name": "r" }),
  },
  {
    name: "orchestrator beside an identity correction",
    ledger: lines(orchestrator, correction),
    args: onItem(),
    defers: true,
  },
  {
    name: "orchestrator beside a round of its item under another repository",
    ledger: lines(orchestrator, {
      ...correction,
      event: "review-round",
      repo: "other",
      run_id: "x",
    }),
    args: onItem(),
    defers: true,
  },
  {
    name: "orchestrator other settings",
    ledger: own,
    args: onItem({ "--effort": "low", "--assets": "../home/assets.yaml" }),
    oracleExitCode: 3,
  },
  {
    name: "orchestrator other ref",
    ledger: own,
    args: onItem({ "--ref": "item-8" }),
    defers: true,
  },
  {
    name: "orchestrator final review",
    ledger: own,
    args: [...onItem(), "--final-review", "--base", "a".repeat(40), "--head", "b".repeat(40)],
    defers: true,
  },
];

/** Writes the sandbox's assets and ledger under a directory literally named `~`. */
const tilde = ({ work }: Checkout): void => {
  mkdirSync(join(work, "~"));
  for (const name of ["assets.yaml", "ledger.jsonl"])
    cpSync(join(work, "../home", name), join(work, "~", name));
};
const directory = ({ work }: Checkout): void =>
  void mkdirSync(join(work, "sub/dir"), { recursive: true });
const linked = (repo: Checkout): void => {
  directory(repo);
  symlinkSync(repo.work, join(repo.work, "../link"));
};
const at = (repoDir: string): string[] => [...flags(), "--repo-dir", repoDir];
const range = ["--final-review", "--base", "a".repeat(40), "--head", "b".repeat(40)];

const pathCases: Case[] = [
  {
    name: "expected assets under a literal tilde",
    prepare: tilde,
    ledger: "",
    args: expected({ "--assets": "~/assets.yaml" }),
  },
  {
    name: "assets under a literal tilde",
    prepare: tilde,
    args: [...flags(), "--assets", "~/assets.yaml"],
  },
  {
    name: "assets under a literal tilde that is not there",
    args: [...flags(), "--assets=~/assets.yaml"],
  },
  {
    name: "retry command keeps the tilde",
    prepare: tilde,
    ledger: lines(receipt({ base: "a".repeat(40), head: "b".repeat(40) })),
    args: [...flags(), "--assets", "~/assets.yaml"],
  },
  {
    name: "catalog under a literal tilde",
    prepare: ({ work }) => {
      mkdirSync(join(work, "~"));
      cpSync(catalog, join(work, "~/catalog.yaml"));
    },
    args: [...flags(), "--catalog", "~/catalog.yaml"],
  },
  {
    name: "catalog under a literal tilde that is not there",
    args: [...flags(), "--catalog", "~/catalog.yaml"],
    defers: true,
  },
  { name: "repo dir below the top", prepare: directory, args: at("sub/dir") },
  { name: "repo dir through a symlink", prepare: linked, args: at("../link") },
  { name: "repo dir below a symlink", prepare: linked, args: at("../link/sub") },
  {
    name: "cap hold from below a symlink",
    prepare: linked,
    ledger: lines(receipt(), ...rounds(3)),
    args: at("../link/sub"),
  },
  {
    name: "retry command keeps the named directory",
    prepare: linked,
    ledger: lines(receipt({ base: "a".repeat(40), head: "b".repeat(40) })),
    args: at("../link/sub"),
  },
  {
    name: "expected from below the top",
    prepare: directory,
    ledger: "",
    args: expected({ "--repo-dir": "sub" }),
  },
  {
    name: "expected cap hold from below a symlink",
    prepare: linked,
    ledger: lines(...rounds(3)),
    args: expected({ "--ref": ref, "--role": "reviewer", "--repo-dir": "../link/sub" }),
  },
  {
    name: "repo dir with an unreadable policy path",
    prepare: (repo) => {
      directory(repo);
      writeFileSync(join(repo.work, "sub/.agents"), "");
    },
    args: at("sub"),
    defers: true,
  },
  {
    name: "repo dir with its own policy",
    prepare: (repo) => {
      directory(repo);
      writeFileSync(join(repo.work, "sub/AGENTS.md"), "## Orchestration\n\n- Repo-name: s\n");
    },
    args: at("sub"),
    defers: true,
  },
  {
    name: "repo dir that leaves a symlink by its parent",
    prepare: (repo) => {
      directory(repo);
      renameSync(join(repo.work, "sub/dir"), join(repo.work, "moved"));
      symlinkSync("../moved", join(repo.work, "sub/dir"));
    },
    args: at("sub/dir/.."),
    defers: true,
  },
  {
    name: "repo dir inside the git directory",
    args: at(".git"),
    defers: true,
  },
  {
    name: "final review range from below the top",
    prepare: directory,
    args: [...at("sub"), ...range],
    defers: true,
  },
];

/** Preferences Python refuses, or a path only it reads right: the engine writes nothing. */
const preferring = (text: string): Record<string, string> => ({
  "assets.yaml": assets.replace("never", `never\n  ${text}`),
});
const malformed = [
  ["null avoided models", "models:\n    avoid:"],
  ["a blank avoided model", 'models:\n    avoid: ["  "]'],
  ["an unprintable avoided model", 'models:\n    avoid: ["a\x7fb"]'],
  [
    "null avoided models with verification off",
    "dispatch:\n    verify: off\n  models:\n    avoid:",
  ],
  [
    "a blank avoided model with verification off",
    'dispatch:\n    verify: off\n  models:\n    avoid: ["  "]',
  ],
  ["a null verification mode", "dispatch:\n    verify:"],
  ["an unknown verification mode", "dispatch:\n    verify: maybe"],
] as const;
const refusedCases: Case[] = [
  ...malformed.flatMap(([name, text]): Case[] => [
    { name: `receipt with ${name}`, files: preferring(text), defers: true, refused: true },
    {
      name: `observed receipt with ${name}`,
      files: { ...preferring(text), "observed.json": observed },
      args: flags(fromFile),
      defers: true,
      refused: true,
    },
    {
      name: `expected with ${name}`,
      files: preferring(text),
      ledger: "",
      args: expected(),
      defers: true,
      refused: true,
    },
  ]),
  {
    name: "assets variable under a literal tilde",
    prepare: tilde,
    env: { AGENT_ORCHESTRATION_ASSETS: "~/assets.yaml" },
    defers: true,
  },
  {
    name: "expected with the assets variable under a literal tilde",
    prepare: tilde,
    env: { AGENT_ORCHESTRATION_ASSETS: "~/assets.yaml" },
    ledger: "",
    args: expected(),
    defers: true,
  },
  // Only the home directory the variable does not name holds a paused plan.
  {
    name: "paused plan beside an assets variable under a literal tilde",
    prepare: tilde,
    env: { AGENT_ORCHESTRATION_ASSETS: "~/assets.yaml" },
    files: {
      "plans/p.md":
        paused("plan", "#12")["plans/p.md"]?.replace('{"plan":"wait"}', '{"plan":"w"}') ?? "",
    },
    args: flags({ "--ref": "p" }),
    defers: true,
  },
  {
    name: "literal tilde that a parent step removes",
    // Python's open fails, so it reads no assets; a lexical join would read these.
    args: [...flags(), "--assets", "~/../../home/assets.yaml"],
    defers: true,
  },
  {
    name: "catalog literal tilde that a parent step removes",
    prepare: ({ work }) => cpSync(catalog, join(work, "catalog.yaml")),
    args: [...flags(), "--catalog", "~/../catalog.yaml"],
    defers: true,
    refused: true,
  },
];

await runCases([...verificationCases, ...orchestratorCases, ...pathCases, ...refusedCases]);
