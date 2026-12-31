import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

import { fixture, pythonSelect, taken } from "../../tooling/parity/select-journal-fixture.ts";
import { runSelect } from "./entry.ts";

const claim = "github.com/acme/orchard#own-1";
const args = (ref: string) =>
  `--role implementer --complexity standard --risk high --run-id turn-1 --available claude:claude-sonnet-5-5,codex:gpt-6-2-sol --ref ${ref}`.split(
    " ",
  );

const plan = (records: Record<string, string>) =>
  [
    "- Repo: acme/orchard",
    "## Current state",
    `<!-- orch:paused ${JSON.stringify(records)} -->`,
    "",
    "### Items",
    "| ID | Item | State | PR / issue | Needs owner |",
    "| --- | --- | --- | --- | --- |",
    "| A | Named claim | pending | github.com/acme/orchard#own-2, #7 | no |",
    "| B | Another case | pending | github.com/acme/orchard#OWN-1 | no |",
    "| own-1 | Item part alone | pending | #9 | no |",
    "| #sr-1c | Bare claim | pending |  | no |",
    "",
  ].join("\n");

const sidecar = (ref: string) =>
  JSON.stringify({
    repo: "orchard",
    threads: [{ id: "t-1", ref, state: "running", role: "implementer" }],
  });

type Case = {
  name: string;
  ref: string;
  records: Record<string, string>;
  threads?: string;
  /** The scope Python holds; without it the call is not paused. */
  scope?: string;
};

const cases: Case[] = [
  { name: "beside unrelated paused refs", ref: claim, records: { "ref #7": "parked" } },
  { name: "beside a paused plan that omits it", ref: claim, records: { plan: "parked" } },
  { name: "whose item part is a paused ID", ref: claim, records: { "item own-1": "parked" } },
  { name: "that differs in case from a row", ref: claim, records: { "item B": "parked" } },
  {
    name: "with a digit first",
    ref: "github.com/acme/orchard#7b",
    records: { "ref #7": "parked" },
  },
  { name: "without a repository", ref: "#own-1", records: { "item own-1": "parked" } },
  {
    name: "beside an unrelated thread",
    ref: claim,
    records: { "ref #7": "parked" },
    threads: "github.com/acme/orchard#own-2",
  },
  {
    name: "a record names",
    ref: claim,
    records: { [`ref ${claim}`]: "parked" },
    scope: `ref p/${claim}`,
  },
  {
    name: "a row of a paused item names",
    ref: "github.com/acme/orchard#own-2",
    records: { "item A": "parked" },
    scope: "item p/A",
  },
  {
    name: "that shares its row with a paused ref",
    ref: "github.com/acme/orchard#own-2",
    records: { "ref #7": "parked" },
    scope: "ref p/#7",
  },
  {
    name: "a paused plan lists",
    ref: "github.com/acme/orchard#own-2",
    records: { plan: "parked" },
    scope: "plan p",
  },
  {
    name: "without a repository that is a paused ID",
    ref: "#sr-1c",
    records: { "item #sr-1c": "parked" },
    scope: "item p/#sr-1c",
  },
  {
    name: "a thread of a paused plan names",
    ref: claim,
    records: { plan: "parked" },
    threads: claim,
    scope: "plan p",
  },
];

for (const { name, ref, records, threads, scope } of cases) {
  await test(`select ${scope === undefined ? "answers" : "defers"} for a named claim ${name}`, () =>
    fixture((b) => {
      const plans = join(b.root, "home", "plans");
      writeFileSync(join(plans, "p.md"), plan(records));
      if (threads !== undefined) writeFileSync(join(plans, "p.threads.json"), sidecar(threads));
      const argv = args(ref);
      const result = runSelect(argv, b.env);
      if (scope !== undefined) {
        assert.deepEqual(result, { kind: "defer", reason: "a plan may pause this ref" });
        assert.equal(readFileSync(b.ledger, "utf8"), "");
        const python = pythonSelect(b, argv);
        assert.equal(python.stdout, `action: hold ${scope} until the owner resumes it\n`);
        assert.equal(readFileSync(b.ledger, "utf8"), "");
        return;
      }
      if (result.kind !== "handled") assert.fail(JSON.stringify(result));
      const { exitCode: exit, stdout, stderr } = result;
      const actual = taken(b, "", { exit, stdout, stderr });
      const python = pythonSelect(b, argv);
      const expected = taken(b, "", { ...python, exit: python.status });
      assert.equal(expected.exit, 0, expected.stdout + expected.stderr);
      assert.ok(expected.rows.length > 0);
      assert.deepEqual(actual, expected);
    }));
}
