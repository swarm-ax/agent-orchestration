// A pull request receipt beside a local plan that reviewed the same range: Python's identity
// admission can hold it (exit 3, nothing written), so the engine must leave the call to Python.
import { pythonRegex } from "../parity/regex.ts";
import {
  flags,
  lines,
  pull,
  receipt,
  runCases,
  shasOf,
  type Case,
  type Fields,
} from "./verdict-harness.process.test.ts";

const range = shasOf();
/** The rows of the reviewed local plan, legacy without `ref_identity` or explicitly local. */
const plan = (identity: Fields): Fields[] =>
  ["implementation", "review-round"].map((event) => ({
    event,
    repo: "r",
    ref: "plan:work",
    run_id: "plan-1",
    ...identity,
    ...range,
    ts: "2026-03-01T11:00:00+00:00",
  }));
const spellings: [string, Fields][] = [
  ["legacy", {}],
  [
    "explicit local",
    { ref_identity: { version: 1, kind: "local", namespace: "r", local_id: "plan:work" } },
  ],
];
/** A checkout none of whose remotes is the pull request's repository. */
const elsewhere = { repoName: "s", remote: "https://github.com/o/s.git" };

const cases: Case[] = [];
for (const role of ["reviewer", "implementer"])
  for (const final of [false, true])
    for (const [spelling, identity] of spellings)
      for (const named of [false, true])
        for (const foreign of [false, true]) {
          const bounds: Record<string, string> = final
            ? { "--base": range.base, "--head": range.head }
            : {};
          const project: Record<string, string> = named ? { "--repo-name": "r" } : {};
          // A final review without --repo-name asks for the receipt's range before the hold.
          const held = !final || named;
          cases.push({
            name: [
              `local plan beside a ${role}`,
              final ? "final review" : "dispatch",
              spelling,
              named ? "named" : "unnamed",
              foreign ? "from another checkout" : "in its checkout",
            ].join(", "),
            args: [...flags({ ...project, ...bounds }), ...(final ? ["--final-review"] : [])],
            ledger: lines(receipt({ role }), ...plan(identity)),
            prepare: (repo) => void pull(repo),
            defers: true,
            ...(held ? { oracleOutput: pythonRegex("hold review; local plan plan:work") } : {}),
            ...(foreign ? elsewhere : {}),
          });
        }

// Without a reviewed chain there is no plan, so the engine still answers as Python does.
for (const role of ["reviewer", "implementer"])
  cases.push({
    name: `plan implementation without a review beside a ${role}`,
    ledger: lines(receipt({ role }), ...plan({}).slice(0, 1)),
    prepare: (repo) => void pull(repo),
    oracleExitCode: 0,
  });

await runCases(cases);
