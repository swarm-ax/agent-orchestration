import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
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

const pull = "github.com/acme/orchard#42";
const reason = "other rows name the pull request";
const offers = "claude:claude-sonnet-5-5,codex:gpt-6-2-sol";
const mark = [{ reader: "cap", current: "distinct", shadow: "unresolved" }];
const unclaimed = {
  version: 1,
  kind: "unverified",
  item_kind: "unknown",
  item_id: "42",
  claim: "",
};
const pick = { repo: "orchard", ref: "#42", ref_identity: unclaimed, role: "implementer" };
const shadowed = ["select", "dispatch-check"].map((event) => ({
  ...pick,
  event,
  run_id: "shadow-" + event,
  ref_shadow: mark,
}));
const siblings = [
  { ...pick, event: "select-receipt", run_id: "plain" },
  { ...provenRound(0, 42), event: "select-receipt" },
];
const familyA = [...shadowed, ...siblings];
const foreign = { repo: "other-repo", ref: "#42", ref_identity: unclaimed };
const familyB = ["select-floor", "friction"].map((event) => ({
  ...foreign,
  event,
  role: "reviewer",
}));

const args = (ref: string): string[] => [
  "--role",
  "reviewer",
  "--implementer",
  "claude-opus-5-5",
  "--complexity",
  "standard",
  "--risk",
  "low",
  "--ref",
  ref,
  "--run-id",
  "turn-1",
  "--available",
  offers,
];

function seed(b: Box, rows: readonly Row[]): string {
  const text = rows.map(jsonLine).join("");
  writeFileSync(b.ledger, text);
  resetWrite();
  return text;
}

function answers(ref: string, rows: readonly Row[]): void {
  fixture((b) => {
    const before = seed(b, rows);
    const n = runSelect(args(ref), b.env);
    if (n.kind !== "handled") assert.fail(JSON.stringify(n));
    const native = taken(b, before, { exit: n.exitCode, stdout: n.stdout, stderr: n.stderr });
    const p = pythonSelect(b, args(ref));
    assert.equal(p.status, 0, p.stdout + p.stderr);
    const python = taken(b, before, { exit: p.status, stdout: p.stdout, stderr: p.stderr });
    assert.deepEqual(native, python);
  });
}

function defers(ref: string, rows: readonly Row[], expected = reason): void {
  fixture((b) => {
    const before = seed(b, rows);
    assert.deepEqual(runSelect(args(ref), b.env), { kind: "defer", reason: expected });
    assert.equal(readFileSync(b.ledger, "utf8"), before);
    assert.equal(writeGuard(["select", ...args(ref)]), undefined);
  });
}

await test("shadowed own picks answer as Python does", () => answers(pull, familyA));

for (const ref of ["#42", "42"])
  await test(`another repository's unclaimed work answers as Python does at ${ref}`, () =>
    answers(ref, familyB));

await test("both forms together answer for the pull request", () =>
  answers(pull, [...familyA, ...familyB]));

const own = provenRound(0, 42);
const cap = { ...own, event: "review-cap", decision: "final-review" };
const elsewhereRound = {
  ...own,
  repo: "other-repo",
  ref: "github.com/acme/grove#42",
  ref_identity: {
    version: 1,
    kind: "pr",
    authority: "github.com",
    repo_path: "acme/grove",
    item_id: "42",
    proof: { fetch: "github.com/acme/grove" },
  },
};
// Proven to be another repository's pull request, so it is no round of this one.
await test("another repository's proven round leaves the answer Python's", () =>
  answers(pull, [...familyA, elsewhereRound]));

const extras: Record<string, Row> = {
  "a review round": own,
  "a review cap": cap,
  "another repository's bare round": { repo: "other-repo", ref: "#42", event: "review-round" },
  "a shadowed round": { ...pick, event: "review-round", round: 1, ref_shadow: mark },
  "a shadowed cap": { ...pick, event: "review-cap", decision: "ask", ref_shadow: mark },
  "a shadowed implementation": { ...pick, event: "implementation", ref_shadow: mark },
  "a control": { ...shadowed[0], pin: true },
  "a parent link": { ...shadowed[0], amends: "earlier" },
  "a shadow that is no list": { ...shadowed[0], ref_shadow: "cap" },
  "a shadow holding null": { ...shadowed[0], ref_shadow: [null] },
  "an identity correction": { event: "identity-correction", repo: "orchard", ref: "#9" },
};
for (const [name, row] of Object.entries(extras))
  await test(`shadowed own picks defer beside ${name}`, () => {
    const corrected = row["event"] === "identity-correction";
    defers(pull, [...familyA, row], corrected ? "identity corrections need Python" : reason);
  });

const foreignExtras: Record<string, Row> = {
  "another repository's proven round": elsewhereRound,
  "a foreign unverified round": { ...foreign, event: "review-round" },
  "a foreign unverified cap": { ...foreign, event: "review-cap", decision: "ask" },
  "a foreign implementation": { ...foreign, event: "implementation" },
  "a foreign control": { ...familyB[0], cap_decision: "land" },
  "a foreign parent link": { ...familyB[0], parent_digest: "x" },
  "a claimed repository": {
    ...familyB[0],
    ref_identity: { ...unclaimed, claim: "other-repo" },
  },
};
for (const [name, row] of Object.entries(foreignExtras))
  await test(`unclaimed work defers beside ${name}`, () => defers("#42", [...familyB, row]));

await test("unclaimed work defers from a declared repository", () =>
  fixture((b) => {
    // A name the policy held in any commit counts as declared.
    const git = (...argv: string[]) => {
      const who = ["-c", "user.name=test", "-c", "user.email=test@example.invalid"];
      execFileSync("git", [...who, ...argv], { cwd: b.work, env: b.env.env });
    };
    for (const name of ["other-repo", "orchard"]) {
      writeFileSync(`${b.work}/AGENTS.md`, `## Orchestration\n\n- Repo-name: ${name}\n`);
      git("add", "AGENTS.md");
      git("commit", "-qm", "policy");
    }
    seed(b, familyB);
    assert.deepEqual(runSelect(args("#42"), b.env), { kind: "defer", reason });
  }));

await test("unclaimed work defers when it shares a commit", () =>
  fixture((b) => {
    seed(
      b,
      familyB.map((row) => ({ ...row, head: "not a commit" })),
    );
    assert.deepEqual(runSelect(args("#42"), b.env), { kind: "defer", reason });
  }));

for (const [name, row] of Object.entries({
  "a round": provenRound(0, 42, "r", { ref: "#42", ref_identity: unclaimed }),
  "an implementation": { ...pick, event: "implementation", ref: pull },
}))
  await test(`unclaimed foreign work beside own ${name} never admits natively`, () =>
    fixture((b) => {
      seed(b, [...familyB, row]);
      assert.equal(runSelect(args("#42"), b.env).kind, "defer");
    }));

// Own rows under the exact canonical identity never reach the shadow rules, so they are checked apart.
const canonical = { ...siblings[1], run_id: "canonical" };
const guarded: Record<string, Row> = {
  "an exact implementation": { ...canonical, event: "implementation" },
  "an exact pinned row": { ...canonical, pin: true },
  "an exact amendment": { ...canonical, amends: "earlier" },
  "an exact null shadow": { ...canonical, ref_shadow: null },
  "a shadow holding a decimal": { ...shadowed[0], ref_shadow: [1.25] },
};
for (const [name, row] of Object.entries(guarded))
  await test(`${name} hands shadowed own picks to Python`, () =>
    fixture((b) => {
      const rows = [...familyA, row];
      const before = seed(b, rows);
      assert.deepEqual(runSelect(args(pull), b.env), { kind: "defer", reason });
      assert.equal(readFileSync(b.ledger, "utf8"), before);
      assert.equal(writeGuard(["select", ...args(pull)]), undefined);
      const p = pythonSelect(b, args(pull));
      assert.ok(p.status === 0 || p.status === 3, p.stdout + p.stderr);
    }));

await test("an exact pinned row also stops unclaimed foreign work", () =>
  defers("#42", [...familyB, { ...pick, event: "select-receipt", pin: true }]));
