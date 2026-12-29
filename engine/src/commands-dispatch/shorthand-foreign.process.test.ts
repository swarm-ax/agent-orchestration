import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { pythonRegex } from "../parity/regex.ts";
import { assets, flags, lines, NOW, receipt, runCases } from "./verdict-harness.process.test.ts";

const ref = "#12";
const identity = { version: 1, kind: "unverified", item_kind: "unknown", item_id: "12", claim: "" };
const selection = receipt({ ref, exact_shorthand: true, ref_identity: identity });
const floor = {
  event: "select-floor",
  ts: NOW,
  repo: "other",
  ref,
  role: "reviewer",
  complexity: "standard",
  risk: "low",
};
const base = {
  args: flags({ "--ref": ref }),
  history: [],
};
const aliases = assets.replace(
  "preferences:\n",
  "preferences:\n  ledger:\n    repo_aliases:\n      other: former\n",
);

await runCases([
  ...[
    floor,
    { ...floor, event: "implementation", run_id: "impl-1" },
    { ...floor, event: "select", run_id: "other-selection", ref_identity: identity },
    { ...floor, event: "report" },
  ].map((row) => ({
    ...base,
    name: `unrelated ${row.event} sharing the shorthand number`,
    ledger: lines(selection, row),
  })),
  {
    ...base,
    name: "unrelated floor beside another item with a checkout commit",
    ledger: lines(selection, floor, {
      ...floor,
      event: "review-round",
      ref: "#987",
      run_id: "round-987",
      result: "clean",
      base: "$HEAD",
    }),
  },
  {
    ...base,
    name: "another row under the number supplies checkout evidence",
    ledger: lines(selection, floor, { ...floor, event: "implementation", base: "$HEAD" }),
    defers: true,
    refused: true,
  },
  {
    ...base,
    name: "an unrelated review cap in a worker dispatch",
    ledger: lines(selection, {
      ...floor,
      event: "review-cap",
      role: "implementer",
      decision: "final-review",
    }),
    defers: true,
    oracleOutput: pythonRegex(String.raw`advisory: #12 \(cap\) current=distinct shadow=unresolved`),
  },
  {
    ...base,
    name: "unrelated review evidence in an orchestrator dispatch",
    ledger: lines(
      { ...selection, role: "orchestrator", complexity: null, risk: null },
      { ...floor, event: "review-round", run_id: "round-1", round: 1, result: "clean" },
      { ...floor, event: "review-cap", role: "implementer", decision: "final-review" },
    ),
  },
  {
    ...base,
    name: "an unrelated review-round with a separate cap advisory",
    ledger: lines(selection, {
      ...floor,
      event: "review-round",
      run_id: "round-1",
      round: 1,
      result: "clean",
    }),
    defers: true,
    oracleOutput: pythonRegex(String.raw`advisory: #12 \(cap\) current=distinct shadow=unresolved`),
  },
  {
    ...base,
    name: "a former checkout name sharing the shorthand number",
    history: ["other"],
    ledger: lines(selection, floor),
    defers: true,
    refused: true,
    oracleOutput: pythonRegex("verified projects: r"),
  },
  {
    ...base,
    name: "an alias of a former checkout name",
    history: ["former"],
    ledger: lines(selection, floor),
    files: { "assets.yaml": aliases },
    defers: true,
    refused: true,
    oracleOutput: pythonRegex("verified projects: r"),
  },
  {
    ...base,
    name: "an alias of the current checkout name with cap evidence",
    ledger: lines(selection, { ...floor, event: "review-cap", decision: "final-review" }),
    files: { "assets.yaml": aliases.replace("other: former", "other: r") },
    defers: true,
  },
  {
    ...base,
    name: "ambiguous Repo-name in a historical policy",
    history: ["first\n- Repo-name: other"],
    ledger: lines(selection, floor),
    defers: true,
  },
  {
    ...base,
    name: "partial-clone history cannot prove a row unrelated",
    prepare: ({ git }) => git("config", "remote.origin.promisor", "true"),
    ledger: lines(selection, floor),
    defers: true,
  },
  {
    ...base,
    name: "shallow history cannot prove a row unrelated",
    history: ["former"],
    prepare: ({ git, work }) =>
      writeFileSync(join(work, ".git/shallow"), git("rev-parse", "HEAD") + "\n"),
    ledger: lines(selection, floor),
    defers: true,
  },
  {
    ...base,
    name: "an unreadable historical policy blob",
    history: ["former"],
    prepare: ({ git, work }) => {
      const blob = git("rev-parse", "HEAD^:AGENTS.md");
      rmSync(join(work, ".git/objects", blob.slice(0, 2), blob.slice(2)));
    },
    ledger: lines(selection, floor),
    defers: true,
  },
  {
    ...base,
    name: "another repository with a commit held by the checkout",
    ledger: lines(selection, { ...floor, base: "$HEAD" }),
    defers: true,
    refused: true,
  },
]);
