// A dispatch-check beside a local plan that reviewed the same range: Python's identity admission
// can hold it (exit 3, nothing written), so the engine must leave such a call to Python. The cases
// cross every form of the call with the plan's rows.
import { writeFileSync } from "node:fs";
import { join } from "node:path";

import { pythonRegex } from "../parity/regex.ts";
import { cleanRef } from "../projection/clean-ref.ts";
import {
  flags,
  lines,
  pull,
  receipt,
  rounds,
  runCases,
  shasOf,
  type Case,
  type Checkout,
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
const unverified = { version: 1, kind: "unverified", item_kind: "unknown", claim: "" };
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

const hold = pythonRegex("hold review; local plan plan:work");
/** An observation the worker's settings match, for `--observed`. */
const seen = JSON.stringify({
  providerInstanceId: "claude",
  model: "claude-opus-5-5",
  effort: "high",
  serviceTier: "default",
  childRunId: "run-1",
  childThreadId: "thread-1",
});
const observe: Pick<Case, "prepare"> = {
  prepare: (repo) => {
    pull(repo);
    writeFileSync(join(repo.work, "seen.json"), seen);
  },
};
const unsettled = { "--provider": null, "--model": null, "--effort": null, "--service-tier": null };
/** `--expected`, with the settings as flags or from an observation. */
const direct = (mode: string, over: Record<string, string | null> = {}): string[] =>
  flags({
    "--selection": null,
    "--expected": "claude:claude-opus-5-5@high",
    ...(mode === "flags"
      ? {}
      : { ...unsettled, "--worker-run": null, "--observed": "seen.json", "--harness": "t3" }),
    ...over,
  });
const url = "https://github.com/o/r/pull/12";
for (const [spelling, identity] of spellings)
  for (const mode of ["flags", "observed"]) {
    for (const role of ["implementer", "reviewer", "orchestrator"])
      cases.push({
        name: `local plan beside --expected for a ${role}, ${mode}, ${spelling}`,
        args: direct(mode, { "--role": role }),
        ledger: lines(...plan(identity)),
        ...observe,
        defers: true,
        oracleOutput: hold,
      });
    cases.push({
      name: `local plan beside --expected by a pull URL, ${mode}, ${spelling}`,
      args: direct(mode, { "--ref": url }),
      ledger: lines(...plan(identity)),
      ...observe,
      defers: true,
      oracleOutput: hold,
    });
  }
cases.push(
  {
    // Python's plan match does not read the project.
    name: "another repository's local plan beside --expected",
    args: direct("flags"),
    ledger: lines(...plan({}).map((row) => ({ ...row, repo: "q" }))),
    prepare: (repo) => void pull(repo),
    defers: true,
    oracleOutput: pythonRegex("hold review"),
  },
  {
    // The review cap would answer before the plan is read.
    name: "local plan beside --expected at the review cap",
    args: direct("flags"),
    ledger: lines(...rounds(3), ...plan({})),
    prepare: (repo) => void pull(repo),
    defers: true,
    oracleOutput: hold,
  },
  {
    name: "local plan beside --expected for a final review",
    args: [
      ...direct("observed", {
        "--role": "reviewer",
        "--base": range.base,
        "--head": range.head,
      }),
      "--final-review",
    ],
    ledger: lines(...plan({})),
    ...observe,
    defers: true,
  },
);
for (const role of ["implementer", "reviewer", "orchestrator"])
  for (const number of ["#12", "12"])
    cases.push({
      name: `local plan beside a shorthand ${role} receipt ${number}`,
      args: flags({ "--ref": number }),
      ledger: lines(
        receipt({
          role,
          ref: number,
          exact_shorthand: true,
          ref_identity: { ...unverified, item_id: "12" },
        }),
        ...plan({}),
      ),
      prepare: (repo) => void pull(repo),
      defers: true,
      oracleOutput: hold,
    });
// A local label names no forge change, so no plan holds it and the engine still answers.
for (const label of ["item-7", "beds"])
  for (const mode of ["plain", "flags", "observed"])
    cases.push({
      name: `local plan beside --expected for the label ${label}, ${mode}`,
      args:
        mode === "plain"
          ? direct("flags", { "--ref": label, "--worker-run": null, ...unsettled })
          : direct(mode, { "--ref": label }),
      ledger: lines(...plan({})),
      ...observe,
      oracleExitCode: 0,
    });

// The other identities `select` writes: a forge issue, and claims that no remote proves.
const claimed = { version: 1, kind: "unverified", claim: "github.com/o/r" };
const forged: [string, string, Fields][] = [
  [
    "an issue URL",
    "https://github.com/o/r/issues/12",
    {
      version: 1,
      authority: "github.com",
      repo_path: "o/r",
      kind: "issue",
      item_id: "12",
      proof: { fetch: "github.com/o/r", route: "issues" },
    },
  ],
  [
    "an unproven issue URL",
    "https://github.com/o/r/issues/12",
    { ...claimed, item_kind: "issue", item_id: "12" },
  ],
  [
    "a claim ref",
    "github.com/o/r#12-slice-3",
    { ...claimed, item_kind: "unknown", item_id: "12-slice-3" },
  ],
];
for (const [form, ref, identity] of forged)
  for (const role of ["implementer", "reviewer", "orchestrator"])
    cases.push({
      name: `local plan beside a ${role} receipt for ${form}`,
      args: flags({ "--ref": ref }),
      ledger: lines(receipt({ role, ref: cleanRef(ref), ref_identity: identity }), ...plan({})),
      prepare: (repo) => void pull(repo),
      defers: true,
      oracleOutput: hold,
    });
// `--resumed` names the worker run again, with and without a receipt.
for (const [form, args, ledger] of [
  ["a receipt", flags(), [receipt(), ...plan({})]],
  ["--expected", direct("flags"), plan({})],
] as const)
  cases.push({
    name: `local plan beside a resumed dispatch with ${form}`,
    args: [...args, "--resumed"],
    ledger: lines(...ledger),
    prepare: (repo) => void pull(repo),
    defers: true,
    oracleOutput: hold,
  });

// Python never reads a forge identity as local, so such rows are no plan and the engine answers.
const forge = { version: 1, authority: "github.com", repo_path: "o/q", item_id: "99" };
const proof = { fetch: "github.com/o/q" };
const pullIdentity = { ...forge, kind: "pr", proof };
const notLocal: [string, Fields][] = [
  ["pull request", pullIdentity],
  ["issue", { ...forge, kind: "issue", proof: { ...proof, route: "issues" } }],
  ["unknown-kind", { ...forge, kind: "unknown", proof }],
  ["unverified", { ...claimed, claim: "github.com/o/q", item_kind: "unknown", item_id: "99" }],
];
const other = (identity: Fields): Fields[] =>
  plan({ ref: cleanRef("github.com/o/q#99"), run_id: "other-1", ref_identity: identity });
for (const [kind, identity] of notLocal)
  for (const role of ["implementer", "reviewer"])
    for (const [form, args, first] of [
      ["--expected", direct("flags", { "--role": role }), []],
      ["a receipt", flags(), [receipt({ role })]],
    ] as const)
      cases.push({
        name: `another item's ${kind} rows beside a ${role} with ${form}`,
        args,
        ledger: lines(...first, ...other(identity)),
        prepare: (repo) => void pull(repo),
        oracleExitCode: 0,
      });
// A plan needs both of its rows to be local.
for (const [half, local, remote] of [
  ["implementation", plan({}).slice(0, 1), other(pullIdentity).slice(1)],
  ["review", plan({}).slice(1), other(pullIdentity).slice(0, 1)],
] as const)
  for (const [form, args, first] of [
    ["--expected", direct("flags"), []],
    ["a receipt", flags(), [receipt()]],
  ] as const)
    cases.push({
      name: `a local ${half} beside a pull request's other row with ${form}`,
      args,
      ledger: lines(...first, ...local, ...remote),
      prepare: (repo) => void pull(repo),
      oracleExitCode: 0,
    });

for (const [form, args, ledger] of [
  ["a receipt", flags({ "--effort": "xhigh" }), [receipt(), ...plan({})]],
  ["--expected", direct("flags", { "--effort": "xhigh" }), plan({})],
] as const)
  cases.push({
    name: `local plan takes precedence over a settings mismatch with ${form}`,
    args,
    ledger: lines(...ledger),
    prepare: (repo) => void pull(repo),
    defers: true,
    oracleOutput: hold,
  });

// Python can label a row without a project as local, whatever its identity says.
cases.push({
  name: "rows without a project beside --expected",
  args: direct("flags"),
  ledger: lines(...other(pullIdentity).map((row) => ({ ...row, repo: undefined }))),
  prepare: (repo) => void pull(repo),
  defers: true,
});

// Historical plans across projects, including this checkout, with distinct bases.
const history = Array.from({ length: 48 }, (_, i) => {
  const repo = i % 8 === 0 ? "r" : `project-${i % 8}`;
  const ref = `plan:work-${Math.floor(i / 8)}`;
  const identity = { version: 1, kind: "local", namespace: repo, local_id: ref };
  return plan({ repo, ref, run_id: `past-${i}`, ref_identity: i % 3 ? identity : undefined }).map(
    (row) => ({ ...row, base: (100 + i).toString(16).padStart(40, "0") }),
  );
}).flat();
for (const role of ["implementer", "reviewer"])
  for (const [mode, args, first] of [
    ["receipt", flags(), [receipt({ role })]],
    ["named receipt", flags({ "--repo-name": "r" }), [receipt({ role })]],
    ["flags", direct("flags", { "--role": role }), []],
    ["observed", direct("observed", { "--role": role }), []],
    ["resumed", [...flags(), "--resumed"], [receipt({ role })]],
  ] as const)
    cases.push({
      name: `mixed history for ${role}, ${mode}`,
      ledger: lines(...history, ...first),
      args: [...args],
      ...observe,
      oracleExitCode: 0,
    });
for (const [mode, args, first] of [
  ["receipt", flags(), [receipt()]],
  ["named receipt", flags({ "--repo-name": "r" }), [receipt()]],
  ["flags", direct("flags"), []],
] as const)
  cases.push({
    name: `mixed history with another project's overlapping plan, ${mode}`,
    ledger: lines(...history, ...plan({ repo: "q" }), ...first),
    args,
    ...observe,
    strictState: true,
    defers: true,
    oracleOutput: hold,
    oracleExitCode: 3,
  });

const sibling = (repo: Checkout) => {
  const { base } = pull(repo);
  repo.git("checkout", "-q", "-b", "sibling", base);
  repo.commit("note.txt", "different change");
  return { base, head: repo.git("rev-parse", "HEAD") };
};
cases.push(
  {
    name: "same base but the reviewed head is on a sibling branch",
    ledger: lines(receipt(), ...plan({})),
    prepare: sibling,
    oracleExitCode: 0,
  },
  {
    name: "same base and the reviewed head precedes the checkout tip",
    ledger: lines(receipt(), ...plan({})),
    prepare: (repo) => {
      pull(repo);
      repo.commit("note.txt", "follow-up");
    },
    strictState: true,
    defers: true,
    oracleExitCode: 3,
    oracleOutput: hold,
  },
  {
    name: "same base but Git cannot resolve the reviewed head",
    ledger: lines(receipt(), ...plan({}).map((row) => ({ ...row, head: "a".repeat(40) }))),
    prepare: (repo) => void pull(repo),
    strictState: true,
    defers: true,
    oracleExitCode: 0,
  },
  {
    name: "unrelated range still leaves a possible number collision",
    ledger: lines(
      receipt(),
      ...plan({ ref: "plan:work-12" }).map((row) => ({
        ...row,
        base: "a".repeat(40),
      })),
    ),
    prepare: (repo) => void pull(repo),
    defers: true,
    oracleExitCode: 0,
  },
);

await runCases(cases);
