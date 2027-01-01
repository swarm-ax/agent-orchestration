// Random receipt keys are compared separately in select-final-catalog.process.test.ts.
import { readFileSync } from "node:fs";

import type { TwinCase } from "../case-runner.ts";

const catalog = readFileSync(
  new URL("../../../../../skills/agent-orchestration/catalog.yaml", import.meta.url),
  "utf8",
);
const ref = "PR-72";
const cap = {
  event: "review-cap",
  repo: "fixture",
  ref,
  decision: "final-review",
  base: "{base}",
  head: "{head}",
  cycle: "fixture-cycle",
};
const range = ["--base", "{base}", "--head", "{head}"];
const final = ["--final-review", ...range];
const alternate = ["--catalog", "catalog.yaml"];
const ledger = ["--ledger", "{config}/ledger.jsonl"];
const assets = [
  "preferences:",
  "  ledger:",
  "    rotate_bytes: 1073741824",
  "  review:",
  "    max_rounds: 3",
  "providers:",
  "  - id: fixture-a",
  "    family: openai",
  "    status: ok",
  "  - id: fixture-b",
  "    family: anthropic",
  "    status: ok",
  "",
].join("\n");

function recording(
  name: string,
  options: string[],
  rows: object[] = [cap],
  reason?: string,
  settings = assets,
): TwinCase {
  return {
    name,
    git: true,
    ledgerCache: false,
    ledgerLocks: true,
    expected: reason === undefined ? "answer" : { exit: 1, reason },
    argv: [
      "select",
      "--role",
      "reviewer",
      "--repo-dir",
      "{work}",
      "--repo",
      "fixture",
      "--run-id",
      "fixture-select",
      "--implementer",
      "gpt-6-2-sol",
      "--risk",
      "high",
      "--complexity",
      "hard",
      "--available",
      "fixture-b:claude-opus-5-6",
      "--ref",
      rows.length ? ref : "github.com/example/fixture#72",
      "--assets",
      "{config}/assets.yaml",
      "--now",
      "2026-01-01T00:00:00+00:00",
      ...options,
    ],
    files: {
      "home/.config/agent-orchestration/assets.yaml": settings,
      "work/catalog.yaml": catalog,
      "home/.config/agent-orchestration/ledger.jsonl": rows
        .map((r) => JSON.stringify(r) + "\n")
        .join(""),
    },
  };
}
const explicit = [...final, ...alternate, ...ledger];
export const writes = [
  recording("explicit ledger", explicit),
  recording("implicit ledger", [...final, ...alternate]),
  recording("ordinary range", [...range, ...alternate], []),
  recording("base only", ["--base", "{base}", ...alternate], []),
  recording("head only", ["--head", "{head}", ...alternate], []),
];
const reserved = { ...cap, worker_run: "claimed" };
const ambiguous = "other rows name the pull request";
export const cases = [
  recording("claimed worker", explicit, [reserved]),
  recording("implicit ledger, claimed worker", [...final, ...alternate], [reserved]),
  recording("missing cap", explicit, []),
  recording(
    "no provider family",
    explicit,
    [reserved],
    undefined,
    assets.replaceAll(/    family: .*\n/gu, ""),
  ),
  recording(
    "malformed family",
    explicit,
    [reserved],
    "the assets file needs the full check",
    assets.replace("family: openai", "family: []"),
  ),
  recording("cap has shadow metadata", explicit, [{ ...cap, ref_shadow: [] }], ambiguous),
  recording("conflicting decisions", explicit, [cap, reserved], ambiguous),
  recording(
    "missing base",
    ["--final-review", "--head", "{head}", ...alternate],
    [cap],
    "select review target needs Python",
  ),
  recording(
    "missing head",
    ["--final-review", "--base", "{base}", ...alternate],
    [cap],
    "select review target needs Python",
  ),
  recording(
    "existing direct hold",
    final,
    [],
    undefined,
    assets.replaceAll(/    family: .*\n/gu, ""),
  ),
];
