import { writeFileSync } from "node:fs";
import { join } from "node:path";

import { pythonRegex } from "../parity/regex.ts";
import { cleanRef } from "../projection/clean-ref.ts";
import {
  assets,
  type Case,
  type Fields,
  flags,
  identity,
  lines,
  receipt,
  ref,
  round,
  rounds,
  runCases,
} from "./verdict-harness.process.test.ts";

const imp = (over: Fields = {}): Fields => receipt({ role: "implementer", ...over });
const capped = lines(receipt(), ...rounds(3));
const review = (yaml: string): Record<string, string> => ({
  "assets.yaml": assets.replace("never", `never\n  review:\n${yaml}`),
});
const written = (...rows: Fields[]): Fields[] =>
  rows.map((over, at) =>
    round({ ref: cleanRef(ref), run_id: `run-${at}0`, round: at + 1, ...over }),
  );
const url = "https://github.com/o/r/pull/12";
const urlIdentity = { ...identity, proof: { fetch: "github.com/o/r", route: "pull" } };
const local = { version: 1, kind: "local", namespace: "r", local_id: "fix-cap" };
const shadow = round({ repo: "other", ref: "#12", ref_identity: undefined });
const findings = { result: "findings", findings: 1 };

const boundary: Case[] = [receipt, imp].flatMap((of) =>
  [2, 3, 4].map((count) => ({
    name: `${String(of().role)} with ${count} of 3 rounds`,
    ledger: lines(of(), ...rounds(count)),
  })),
);

const policies: Case[] = [
  ...["ask", "close-and-redesign", "final-review"].flatMap((on) => [
    { name: `on_cap ${on} of the assets`, ledger: capped, files: review(`    on_cap: ${on}`) },
    {
      name: `on_cap ${on} of the repository`,
      ledger: capped,
      policy: `Review-options: {"on_cap": "${on}"}`,
    },
  ]),
  {
    name: "an unknown on_cap",
    ledger: capped,
    files: review("    on_cap: merge"),
    defers: true,
    refused: true,
  },
  {
    name: "blocking follow-ups before the cap",
    ledger: lines(receipt(), ...written(findings, findings, findings)),
    policy: 'Review-options: {"block_followups_before_cap": true}',
  },
  {
    name: "a correction cycle that only a final review reads",
    ledger: capped,
    policy: 'Review-options: {"post_cap_fix_review": "once"}',
  },
];

const classed = (kind: string): Fields => ({ ...findings, finding_classes: { [kind]: 1 } });
const patched = (...ids: string[]): Fields[] =>
  written(...ids.map((patch) => ({ ...findings, patch_id: patch.repeat(40) })));
const histories: Case[] = [
  {
    name: "a last clean round",
    ledger: lines(receipt(), ...written(findings, findings, { result: "clean", findings: 0 })),
  },
  {
    name: "findings a later round resolves",
    ledger: lines(
      receipt(),
      ...written(classed("regression"), findings, { result: "clean", resolves: ["run-00"] }),
    ),
  },
  {
    name: "accepted risks",
    ledger: lines(
      receipt(),
      ...written(...Array.from({ length: 3 }, () => classed("accepted-risk"))),
    ),
  },
  { name: "one patch reviewed three times", ledger: lines(receipt(), ...patched("a", "a", "a")) },
  { name: "three patches", ledger: lines(receipt(), ...patched("a", "b", "c")) },
  {
    name: "one patch reviewed three times, counted by review",
    ledger: lines(receipt(), ...patched("a", "a", "a")),
    policy: 'Review-options: {"round_counting": "review"}',
  },
  {
    name: "another repository's round beside the cap",
    ledger: lines(receipt(), ...rounds(3), shadow),
  },
  {
    name: "another repository's round beside the cap, with --repo-name",
    ledger: lines(receipt(), ...rounds(3), shadow),
    args: flags({ "--repo-name": "r" }),
    defers: true,
    refused: true,
  },
  {
    name: "a recorded cap decision",
    ledger: lines(
      receipt(),
      ...rounds(3),
      round({ event: "review-cap", decision: "final-review" }),
    ),
    defers: true,
    refused: true,
  },
  {
    name: "a receipt already bound to this turn",
    ledger: lines(
      receipt(),
      { ...receipt(), event: "select", worker_run: "run-1", exact_run: true },
      ...rounds(3),
    ),
  },
];

const calls: Case[] = [
  {
    name: "the cap recovery command retains the explicit assets path",
    args: flags({ "--assets": "custom assets.yaml" }),
    prepare: ({ work }) => {
      writeFileSync(join(work, "custom assets.yaml"), assets);
      writeFileSync(join(work, "ledger.jsonl"), capped);
    },
    oracleExitCode: 3,
    oracleOutput: pythonRegex(String.raw`action: .*--assets 'custom assets\.yaml'`),
  },
  {
    name: "a named ledger",
    args: flags({ "--ledger": "named.jsonl" }),
    prepare: ({ work }) => writeFileSync(join(work, "named.jsonl"), capped),
  },
  { name: "a named checkout", args: flags({ "--repo-dir": "." }), ledger: capped },
  {
    name: "a named checkout, from a subdirectory",
    args: flags({ "--repo-dir": ".." }),
    cwd: "sub",
    ledger: capped,
  },
  { name: "a call from a subdirectory", cwd: "sub", ledger: capped },
  { name: "a named repository", args: flags({ "--repo-name": "r" }), ledger: capped },
  { name: "a harness flag", args: flags({ "--harness": "codex" }), ledger: capped },
  { name: "a harness variable", env: { AGENT_ORCHESTRATION_HARNESS: "codex" }, ledger: capped },
  { name: "the t3 harness", args: flags({ "--harness": "t3" }), ledger: capped },
  { name: "a resumed check", args: flags().concat("--resumed"), ledger: capped },
  { name: "another context", args: flags({ "--risk": "high" }), ledger: capped },
  {
    name: "rounds under the raw ref",
    ledger: lines(receipt(), ...rounds(3).map((r) => ({ ...r, ref }))),
  },
  {
    name: "a pull request URL",
    args: flags({ "--ref": url }),
    ledger: lines(
      receipt({ ref: cleanRef(url), ref_identity: urlIdentity }),
      ...rounds(3).map((r) => ({ ...r, ref: cleanRef(url), ref_identity: urlIdentity })),
    ),
  },
  ...[2, 3].map((count) => ({
    name: `a pull request URL beside another repository's round, ${count} of 3 rounds`,
    args: flags({ "--ref": url }),
    ledger: lines(
      receipt({ ref: cleanRef(url), ref_identity: urlIdentity }),
      ...rounds(count).map((r) => ({ ...r, ref: cleanRef(url), ref_identity: urlIdentity })),
      shadow,
    ),
  })),
  {
    name: "a local item",
    args: flags({ "--ref": "fix-cap" }),
    ledger: lines(
      imp({ ref: "fix-cap", ref_identity: local }),
      ...rounds(3).map((r) => ({ ...r, ref: "fix-cap", ref_identity: local })),
    ),
  },
  {
    name: "a local receipt against a capped pull request",
    ledger: lines(imp({ ref: "fix-cap", ref_identity: local }), ...rounds(3)),
    defers: true,
    refused: true,
  },
  {
    name: "--assets with a parent directory",
    args: flags({ "--assets": "../home/assets.yaml" }),
    ledger: capped,
    refused: true,
  },
  {
    name: "a --catalog that is no catalog",
    args: flags({ "--catalog": "../home/assets.yaml" }),
    ledger: capped,
    defers: true,
    refused: true,
  },
];

await runCases([...boundary, ...policies, ...histories, ...calls]);
