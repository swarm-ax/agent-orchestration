import assert from "node:assert/strict";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import test from "node:test";

import {
  fixture,
  jsonLine,
  provenRound,
  pythonSelect,
  taken,
  type Box,
} from "../../tooling/parity/select-journal-fixture.ts";
import { resetWrite, writeGuard } from "../slice-router/wrote.ts";
import { runSelect } from "./entry.ts";

type Row = Record<string, unknown>;
type Spec = {
  name: string;
  rows: readonly Row[];
  ref?: string;
  role?: "implementer" | "reviewer";
  prefs?: string;
  policy?: string;
  extra?: readonly string[];
  exit?: 0 | 3;
  says?: string;
  silent?: string;
  marks?: readonly string[];
};

const reason = "other rows name the pull request";
const inspect = "action: hold review; inspect identity with orch.py correct-identity";
const capped = "action: run orch.py review-round --cap --ref ";
const canonical = "github.com/acme/orchard#42";
const url = "https://github.com/acme/orchard/pull/42";
const flat = "https:-github.com-acme-orchard-pull-42";
const forge = { version: 1, authority: "github.com", repo_path: "acme/orchard", item_id: "42" };
const fetched = { fetch: "github.com/acme/orchard" };
const proven = { ...forge, kind: "pr", proof: fetched };
const routed = { ...forge, kind: "pr", proof: { ...fetched, route: "pull" } };
const adapted = { ...forge, kind: "pr", proof: { adapter: "github", target: canonical } };
const bare = { version: 1, kind: "unverified", item_kind: "unknown", item_id: "42", claim: "" };

const round = (at: number, extra: Row = {}): Row => provenRound(at, 42, `run-${at}0`, extra);
const rounds = (count: number, extra: Row = {}): Row[] =>
  Array.from({ length: count }, (_, at) => round(at, extra));
const viaUrl = { ref: flat, ref_identity: routed };
const cap = (extra: Row = {}): Row => {
  const { round: _round, outcome: _outcome, run_id: _run, ...row } = round(3);
  return { ...row, event: "review-cap", decision: "final-review", ...extra };
};
const local = { version: 1, kind: "local", namespace: "orchard", local_id: "i-42" };
const named = { ref: "i-42", ref_identity: local };

function args({ ref = "#42", role = "reviewer", extra = [] }: Partial<Spec>): string[] {
  return [
    ...["--role", role, "--complexity", "standard", "--risk", "low"],
    ...(role === "reviewer" ? ["--implementer", "claude-opus-5-5"] : []),
    ...["--ref", ref, "--run-id", "turn-1"],
    ...["--available", "claude:claude-sonnet-5-5,codex:gpt-6-2-sol", ...extra],
  ];
}

function seed(b: Box, { rows, prefs = "", policy = "" }: Partial<Spec>): string {
  const text = (rows ?? []).map(jsonLine).join("");
  writeFileSync(b.ledger, text);
  if (prefs !== "") appendFileSync(b.env.assetsPath, prefs);
  if (policy !== "") appendFileSync(`${b.work}/AGENTS.md`, policy);
  resetWrite();
  return text;
}

function answers(spec: Spec): void {
  fixture((b) => {
    const before = seed(b, spec);
    const argv = args(spec);
    const n = runSelect(argv, b.env);
    if (n.kind !== "handled") assert.fail(JSON.stringify(n));
    const native = taken(b, before, { exit: n.exitCode, stdout: n.stdout, stderr: n.stderr });
    const p = pythonSelect(b, argv);
    const python = taken(b, before, { exit: p.status, stdout: p.stdout, stderr: p.stderr });
    assert.deepEqual(native, python);
    assert.equal(python.exit, spec.exit ?? 0, python.stdout + python.stderr);
    if (spec.exit === 3) assert.deepEqual(native.rows, []);
    if (spec.says !== undefined) assert.ok(python.stdout.includes(spec.says), python.stdout);
    if (spec.silent !== undefined) assert.ok(!python.stdout.includes(spec.silent), python.stdout);
    if (spec.marks !== undefined) {
      const [receipt] = python.rows as { ref_shadow?: { current: string }[] }[];
      assert.deepEqual(
        (receipt?.ref_shadow ?? []).map((mark) => mark.current),
        spec.marks,
      );
    }
  });
}

function defers(spec: Spec, expected: string): void {
  fixture((b) => {
    const before = seed(b, spec);
    const argv = args(spec);
    assert.deepEqual(runSelect(argv, b.env), { kind: "defer", reason: expected });
    assert.equal(readFileSync(b.ledger, "utf8"), before);
    assert.equal(writeGuard(["select", ...argv]), undefined);
  });
}

const review = (lines: string): string => `preferences:\n  review:\n${lines}`;
const two = rounds(2);
const same = "advisory: #42 (cap) current=same shadow=unresolved";
const work = ["select-receipt", "select", "dispatch-check", "implementation", "escalate"].map(
  (event) => ({ ...round(0), event, run_id: `${event}-1`, role: "implementer" }),
);
const patched = (patch: string, extra: Row = {}): Row => ({ patch_id: patch, ...extra });

const passes: Spec[] = [
  { name: "one proven round", rows: rounds(1), says: same, marks: ["same"] },
  { name: "two proven rounds", rows: two, says: same, marks: ["same"] },
  { name: "an implementer's proven rounds", rows: two, role: "implementer", marks: ["same"] },
  { name: "rounds beside other work", rows: [...work, ...two], marks: ["same"] },
  { name: "a number without a mark", rows: two, ref: "42", marks: ["distinct"] },
  { name: "rounds under a URL", rows: rounds(2, viaUrl), marks: ["distinct"] },
  { name: "a raw URL round", rows: rounds(1, { ref: url, ref_identity: routed }) },
  { name: "an adapter's round", rows: rounds(1, { ref_identity: adapted }), marks: ["same"] },
  {
    name: "both spellings in ledger order",
    rows: [round(0, viaUrl), round(1)],
    marks: ["distinct", "same"],
  },
  {
    name: "a repeated run counts once",
    rows: [...two, round(1, { outcome: "clean" })],
    marks: ["same"],
  },
  {
    name: "a higher limit",
    rows: rounds(3),
    prefs: review("    max_rounds: 4\n"),
    marks: ["same"],
  },
  {
    name: "another repository's local label holding the number",
    rows: [
      { event: "friction", repo: "grove", ref: "i-05ef42" },
      { event: "select", repo: "grove", ref: "a-42-b", role: "reviewer", run_id: "x" },
    ],
    silent: "advisory: #42",
    marks: [],
  },
];

const holds: Spec[] = [
  { name: "the last round of the limit", rows: rounds(3), says: capped + canonical },
  { name: "rounds over the limit", rows: rounds(4), says: capped + canonical },
  { name: "an implementer at the limit", rows: rounds(3), role: "implementer", says: capped },
  {
    name: "a limit of one round",
    rows: rounds(1),
    prefs: review("    max_rounds: 1\n"),
    says: capped,
  },
  { name: "a URL at the limit", rows: rounds(3, viaUrl), says: inspect },
  { name: "a number without a mark at the limit", rows: rounds(3), ref: "42", says: inspect },
  { name: "one spelling below the limit", rows: [...two, round(2, viaUrl)], says: inspect },
  {
    name: "unverified rounds of one patch still spend",
    rows: rounds(3, patched("p")),
    says: inspect,
  },
  {
    name: "each round charged",
    rows: rounds(3, patched("p", { charge_v1: 1 })),
    says: capped,
  },
  {
    name: "each review counted",
    rows: rounds(3, patched("p")),
    prefs: review("    round_counting: review\n"),
    says: capped,
  },
  {
    name: "a preserved patch",
    rows: [
      round(0, patched("p")),
      round(1, patched("q", { preserved_from: "p" })),
      round(2, patched("r")),
    ],
    says: inspect,
  },
  {
    name: "budget keys as patches",
    rows: [round(0, { budget_key: "p" }), round(1, { budget_key: "p" }), round(2)],
    says: inspect,
  },
  {
    name: "a hygiene round still spends",
    rows: [...two, round(2, { hygiene_delta: true, charge_v1: 0 })],
    says: capped,
  },
  { name: "a cap decision alone", rows: [cap()], says: inspect },
  { name: "a cap decision over the limit", rows: [...rounds(3), cap()], says: inspect },
  { name: "a versioned cap decision", rows: [...two, cap({ cap_v1: 1 })], says: inspect },
  { name: "a cap under a URL", rows: [cap(viaUrl)], says: inspect },
  { name: "a final round", rows: [round(0, { cap_decision: "land" })], says: inspect },
  { name: "a final round after three", rows: rounds(4, { cap_decision: "land" }), says: inspect },
  {
    name: "a named checkout",
    rows: rounds(3),
    extra: ["--repo-dir", "."],
    says: "--repo-dir .",
  },
  {
    name: "a named checkout with a cap",
    rows: [cap()],
    extra: ["--repo-dir", "../work"],
    says: "--repo-dir ../work",
  },
  {
    name: "the repository's own limit does not widen the identity limit",
    rows: rounds(3),
    policy: '- Review-options: {"max_rounds": 9}\n',
    says: capped,
  },
  { name: "a local item's cap", ref: "i-42", rows: [cap(named)], says: capped + "i-42" },
  {
    name: "a local item's cap after its rounds",
    ref: "i-42",
    rows: [...rounds(3, named), cap(named)],
    says: capped + "i-42",
  },
  {
    name: "a local item's redesign",
    ref: "i-42",
    rows: [cap(named), cap({ ...named, decision: "close-and-redesign" })],
    says: capped + "i-42",
  },
  {
    name: "a local item's question",
    ref: "i-42",
    role: "implementer",
    rows: [cap({ ...named, decision: "ask" })],
    says: "then report it to the user",
  },
  {
    name: "a local item's versioned cap",
    ref: "i-42",
    rows: [cap({ ...named, cap_v1: 1 })],
    says: capped + "i-42",
  },
];

for (const spec of passes) await test(`${spec.name} answers as Python does`, () => answers(spec));
for (const spec of holds)
  await test(`${spec.name} holds as Python does`, () => answers({ ...spec, exit: 3 }));

const issue = { ...forge, kind: "issue", proof: fetched };
const elsewhere = { ...proven, repo_path: "acme/grove", proof: { fetch: "github.com/acme/grove" } };
const foreignRound = round(1, {
  repo: "grove",
  ref: "github.com/acme/grove#42",
  ref_identity: elsewhere,
});
const deferred: Record<string, readonly Row[]> = {
  "an exact round": [round(0), round(1, { ref: "#42", ref_identity: bare })],
  "an issue's round": rounds(1, { ref_identity: issue }),
  "a round of another number's identity": rounds(1, { ref_identity: { ...proven, item_id: "7" } }),
  "a round without identity": rounds(1, { ref_identity: undefined }),
  "a round without a run": rounds(1, { run_id: undefined }),
  "a round with a malformed run": rounds(1, { run_id: "a b" }),
  "an amended round": rounds(1, { amends: "earlier" }),
  "a round with a parent digest": rounds(1, { parent_digest: "x" }),
  "a pinned round": rounds(1, { pin: true }),
  "a disputed round": rounds(1, { disputed_authorship: true }),
  "a damaged shadow": rounds(1, { ref_shadow: "cap" }),
  "a cap decision that is no text": rounds(1, { cap_decision: 1 }),
  "a charge that is no number": rounds(1, { charge_v1: true }),
  "a cap without a decision": [cap({ decision: undefined })],
  "a reviewer's cap": [cap({ role: "reviewer" })],
  "another repository's round": [round(0), foreignRound],
  "a cap beside unclaimed foreign work": [
    cap(),
    { event: "select-floor", repo: "grove", ref: "#42", ref_identity: bare, role: "reviewer" },
  ],
  "another repository's implementation": [
    { event: "implementation", repo: "grove", ref: "i-05ef42" },
  ],
  "another repository's linked label": [
    { event: "friction", repo: "grove", ref: "i-05ef42", linked_issues: ["#42"] },
  ],
};
for (const [name, rows] of Object.entries(deferred))
  await test(`${name} leaves the number to Python`, () => defers({ name, rows }, reason));

await test("an identity correction leaves proven rounds to Python", () =>
  defers(
    { name: "", rows: [...two, { event: "identity-correction", repo: "orchard", ref: "#9" }] },
    "identity corrections need Python",
  ));

const localDeferred: Record<string, Row> = {
  "a cap without identity": cap({ ref: "i-42", ref_identity: undefined }),
  "a cap of another repository": cap({ ...named, repo: "grove" }),
  "a cap of another namespace": cap({ ...named, ref_identity: { ...local, namespace: "grove" } }),
  "an amended cap": cap({ ...named, amends: "earlier" }),
  "a shadowed cap": cap({ ...named, ref_shadow: [] }),
  "an unknown decision": cap({ ...named, decision: "land" }),
};
for (const [name, row] of Object.entries(localDeferred))
  await test(`${name} leaves the local item to Python`, () =>
    defers({ name, ref: "i-42", rows: [row] }, reason));

await test("a new round under the lock is read again before the answer", () =>
  fixture((b) => {
    const start = seed(b, { rows: two });
    const third = jsonLine(round(2));
    let added = false;
    b.env.selectHooks = {
      beforeLock: () => {
        if (!added) appendFileSync(b.ledger, third);
        added = true;
      },
    };
    const n = runSelect(args({}), b.env);
    assert.equal(added, true);
    assert.equal(readFileSync(b.ledger, "utf8"), start + third);
    const p = pythonSelect(b, args({}));
    assert.deepEqual([n.exitCode, n.stdout, n.stderr], [p.status, p.stdout, p.stderr]);
    assert.equal(p.status, 3, p.stdout);
  }));
