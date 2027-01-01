import plugin from "../../../../../.claude-plugin/plugin.json" with { type: "json" };
import { shellQuote } from "../../shell.ts";
import type { TwinCase } from "../case-runner.ts";

const ref = "#7";
const full = "github.com/example/fixture#7";
const now = "2026-01-01T00:00:00+00:00";
const ledger = "home/.config/agent-orchestration/ledger.jsonl";
const review = (item: string, risk: string, available: string) => [
  "select",
  "--role",
  "reviewer",
  "--ref",
  item,
  "--implementer",
  "claude:claude-opus-5-5",
  "--risk",
  risk,
  "--complexity",
  "standard",
  "--now",
  now,
  "--available",
  available,
];
const available = "claude:claude-opus-5-5,codex:gpt-6-2-sol";
const argv = review(ref, "low", available);
const repair = review(full, "low", available);

const fixture = {
  git: true,
  ledgerCache: false,
  ledgerLocks: true,
  files: {
    "home/.config/agent-orchestration/assets.yaml":
      "version: 1\nproviders:\n  - id: claude\n    status: ok\n  - id: codex\n    status: ok\n",
    [ledger]: "",
  },
} as const;

// Only the generated event ID can vary. The row and the number of appends are pinned.
const floor = RegExp.escape(
  JSON.stringify({
    event: "select-floor",
    ts: now,
    repo: "fixture",
    ref,
    role: "reviewer",
    complexity: "standard",
    risk: "low",
    ref_identity: { version: 1, kind: "unverified", item_kind: "unknown", item_id: "7", claim: "" },
    host_id: "case-fixture",
    idempotency_key: "MINTED",
    skill_version: plugin.version,
  }) + "\n",
).replace("MINTED", "[0-9a-f]{32}");
const dispatch = {
  exit: 0,
  stdout: [
    "REVIEWER ONLY: Start the report with these headers, using one verdict and actual counts.",
    "VERDICT: clean|findings|regression|design-gap (use findings + regression-vs-base on round 1 or vs base; regression only after a prior fix)",
    "FINDINGS: CLASS=COUNT ... (required for findings; clean permits positive counts only for follow-up or accepted-risk); when VERDICT is not clean, also include a separate line starting with ITEMS: <id>:<class>:<real|ci|contrived> ... (e.g. ITEMS: F1:security:real F2:accepted-risk:contrived)",
    "Finding classes: regression-vs-base, security, data-loss, follow-up, accepted-risk, false-pass, hang, ci-fail, other",
    "action: dispatch reviewer codex/gpt-6-2-sol @ low (service_tier=default) now",
    "",
  ].join("\n"),
  stderr: "",
  writes: [ledger],
};

export const cases = [
  {
    ...fixture,
    name: "unverified reviewer ref",
    argv,
    expected: {
      difference: "D-3391-short-ref",
      python: [
        { ...dispatch, ledger: new RegExp(floor, "u") },
        { ...dispatch, ledger: new RegExp(floor.repeat(2), "u") },
      ],
      candidate: {
        stdout:
          "action: hold selection; '#7' names no verified repository, so no later command could match its review rows; nothing was written; " +
          `use ${full} in dispatch-check, review-round and land-check too; run orch.py ${repair.map(shellQuote).join(" ")}\n`,
        ledger: "",
      },
    },
  },
  // The printed repair dispatches; independently minted ledger IDs still differ here.
  { ...fixture, name: "verified repair", argv: repair, expected: "answer" },
  {
    ...fixture,
    name: "Python records a quota follow-up",
    argv: review(ref, "high", "codex:gpt-6-2-sol"),
    files: {
      ...fixture.files,
      "home/.config/agent-orchestration/assets.yaml": [
        "version: 1",
        "providers:",
        "  - {id: claude, status: ok}",
        "  - {id: codex, status: exhausted, exhausted_until: 2026-01-01T03:00:00+00:00}",
        "",
      ].join("\n"),
    },
    expected: "answer",
  },
  { ...fixture, name: "parse error", argv: [...argv, "--not-a-real-option"], expected: "answer" },
  {
    ...fixture,
    name: "unrelated earlier hold",
    argv: [...argv, "--final-review"],
    expected: "answer",
  },
] satisfies TwinCase[];
