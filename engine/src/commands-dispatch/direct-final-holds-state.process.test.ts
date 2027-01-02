import { chmodSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { pythonRegex } from "../parity/regex.ts";
import { argv, range, type Row, runRows } from "./direct-final-harness.process.test.ts";
import { assets, paused } from "./verdict-harness.process.test.ts";

// Refusals of an explicit final turn without a receipt (B11a, #3495) over the expected rung, the
// plan, the policy and the ledger; direct-final-holds.process.test.ts states what both cover.

const action = (text: string) => pythonRegex(`^action: ${text}`, "mu");
const withPreference = (text: string) => assets.replace("preferences:\n", `preferences:\n${text}`);
const verifyOff = withPreference("  dispatch:\n    verify: off\n");

const holds: Row[] = [
  {
    name: "malformed expected rung",
    args: argv({ "--expected": "claude" }),
    expect: "answered",
    exit: 1,
    oracle: action("pass --expected P:M@E"),
  },
  {
    name: "unreadable expected receipt",
    args: argv({ "--expected": "@missing.json" }),
    expect: "answered",
    exit: 1,
    oracle: action("pass a readable JSON select receipt with --expected @FILE"),
  },
  {
    name: "expected receipt that is no select row",
    args: argv({ "--expected": "@receipt.json" }),
    prepare: (repo) => writeFileSync(join(repo.work, "receipt.json"), "{}"),
    expect: "answered",
    exit: 1,
    oracle: action("pass a select ledger row with --expected @FILE"),
  },
  {
    name: "expected receipt of another role",
    args: argv({ "--expected": "@receipt.json" }),
    prepare: (repo) =>
      writeFileSync(
        join(repo.work, "receipt.json"),
        JSON.stringify({
          event: "select",
          requested: "claude:claude-opus-5-5@high",
          role: "implementer",
        }),
      ),
    expect: "answered",
    exit: 1,
    oracle: action("match --role 'reviewer' to the receipt role 'implementer' or omit --role"),
  },
  {
    name: "a plan pausing this pull request",
    files: paused("ref o/r#12"),
    expect: "answered",
    exit: 0,
  },
  {
    name: "invalid dispatch verification setting",
    files: { "assets.yaml": withPreference("  dispatch:\n    verify: maybe\n") },
    expect: "deferred",
    exit: 1,
    oracle: action("set preferences.dispatch.verify to check or off"),
  },
  {
    name: "unreadable selection catalog",
    args: argv({ "--catalog": "missing-catalog.yaml" }),
    expect: "deferred",
    exit: 1,
    oracle: action("restore the selection catalog before checking dispatch"),
  },
  {
    name: "policy needing a newer skill",
    prepare: (repo) =>
      repo.commit("AGENTS.md", "## Orchestration\n\n- Repo-name: r\n- Skill-version: >=99.0.0\n"),
    expect: "deferred",
    exit: 3,
    oracle: action("hold dispatch; "),
  },
  {
    name: "unreadable ledger file",
    prepare: (repo) => chmodSync(join(repo.work, "../home/ledger.jsonl"), 0o000),
    expect: "deferred",
    exit: 3,
    oracle: action("hold review; restore access to the review ledger"),
  },
  {
    name: "read-only ledger file",
    prepare: (repo) => chmodSync(join(repo.work, "../home/ledger.jsonl"), 0o444),
    expect: "deferred",
    exit: 1,
    oracle: action("restore ledger access and rerun"),
  },
  {
    name: "empty explicit turn",
    args: argv({ "--worker-run": "" }),
    expect: "answered",
    exit: 3,
    oracle: action(
      'run orch\\.py .*dispatch-check --final-review .* --worker-run "\\$REVIEW_RUN_ID"$',
    ),
  },
  {
    name: "final review by an implementer",
    args: argv({ "--role": "implementer" }),
    expect: "answered",
    exit: 3,
    oracle: action("run orch\\.py --harness t3 review-round --cap "),
  },
  {
    name: "head outside the checkout",
    args: argv({ "--head": "e".repeat(40) }),
    expect: "deferred",
    exit: 1,
    oracle: action(
      `rerun dispatch-check --final-review with --base ${range.base} --head ${range.head}`,
    ),
  },
  {
    name: "empty item label",
    args: argv({ "--ref": " " }),
    expect: "deferred",
    exit: 1,
    oracle: action("pass a single-line item label with --ref"),
  },
  {
    name: "dispatch verification off",
    files: { "assets.yaml": verifyOff },
    expect: "answered",
    exit: 0,
    oracle: pythonRegex("^dispatch-check: off$", "mu"),
  },
  {
    name: "unreadable ledger",
    ledger: "{not json\n",
    expect: "deferred",
    exit: 3,
    oracle: action("hold review; repair malformed review ledger row in ledger.jsonl line 1"),
  },
];

await runRows("final claim holds", holds);
