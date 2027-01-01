// Boxes for `select --ref --run-id --catalog`: one state and its independent copy for each engine.
import { cpSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { TestContext } from "node:test";

import { pythonRegex } from "../../src/parity/regex.ts";
import { createBox, type Box } from "./select-journal-fixture.ts";

export type Shown = { status: number | null; stdout: string; stderr: string };
const rated = (id: string, family: string, score: number): string =>
  [
    `  - id: ${id}`,
    `    name: ${id}`,
    `    family: ${family}`,
    "    rating: rated",
    "    source: example",
    "    cost: normal",
    `    scores: {high: ${score}}`,
    "    strengths: [general-coding, code-review]",
    "",
  ].join("\n");
export const catalogOf = (a: number, b: number): string =>
  [
    "version: 1",
    "index_versions:",
    '  example: {name: Example, source: "https://example.invalid/r", retrieved: 2026-11-20}',
    "models:",
    rated("engine-a", "family-a", a) + rated("engine-b", "family-b", b),
  ].join("\n");
const catalog = catalogOf(65, 66);

/** An overlay `check` accepts beside the shipped catalog: its index is one of that catalog's. */
export const overlay = ("models:\n" + rated("engine-a", "family-a", 1)).replace(
  "example",
  "aa-v5.0.1",
);

const NOW = "2026-11-20T21:00:00Z";
const sized = [
  "--complexity=hard",
  "--risk=medium",
  "--available=claude:engine-a,codex:engine-b",
  `--now=${NOW}`,
];
export const roles = {
  implementer: sized,
  reviewer: ["--role", "reviewer", "--implementer", "engine-a", ...sized],
};
export const forge = "github.com/acme/orchard#7";
export const item = ["--ref", forge, "--run-id", "turn-1"];
export const flagged = ["--catalog", "alt.yaml"];
export const plain = [...roles.implementer, ...item, ...flagged];
export const local = (b: Box): string => join(dirname(b.env.assetsPath), "catalog.local.yaml");
export const index = (b: Box): string => b.ledger + ".gates.json";

export function boxed(t: TestContext, rawLedger = ""): Box {
  const b = createBox({ rawLedger });
  t.after(() => rmSync(b.root, { recursive: true, force: true }));
  writeFileSync(join(b.work, "alt.yaml"), catalog);
  return b;
}

/** An independent copy of the state, at its own root. */
export function twin(t: TestContext, b: Box): Box {
  const copy = createBox({ rawLedger: "" });
  t.after(() => rmSync(copy.root, { recursive: true, force: true }));
  for (const name of ["home", "work"]) {
    rmSync(join(copy.root, name), { recursive: true });
    cpSync(join(b.root, name), join(copy.root, name), { recursive: true });
  }
  return copy;
}

const VOLATILE = pythonRegex(String.raw`"(ts|idempotency_key)":"[^"]*"`, "g");
const DERIVED = pythonRegex(
  String.raw`^(state|cache|config|plans|assets\.yaml|catalog\.local|ledger\.jsonl\.selection-cache)`,
);
/** What a call leaves beside the ledger; SQLite locks and derived caches by name only. */
export function state(b: Box): string[][] {
  const folder = dirname(b.ledger);
  return readdirSync(folder, { recursive: true, encoding: "utf8" })
    .filter((name) => !DERIVED.test(name))
    .sort()
    .map((name) => [
      name,
      name.endsWith(".sqlite")
        ? ""
        : readFileSync(join(folder, name), "utf8").replaceAll(VOLATILE, '"$1":""'),
    ]);
}

export const rows = (b: Box): Record<string, unknown>[] =>
  readFileSync(b.ledger, "utf8")
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => JSON.parse(line) as Record<string, unknown>);

export function gateIndex(ref: string): string {
  const [gate, name] = ["select", `orchard/${ref}`];
  const entry = {
    gate,
    ref: name,
    reason: "hold",
    inputs: "0".repeat(64),
    grants: {},
    retry_after: null,
    followups: [],
  };
  return JSON.stringify({ [`${gate}:${name}`]: entry }) + "\n";
}
