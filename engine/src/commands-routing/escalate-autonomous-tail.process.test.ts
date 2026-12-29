import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

import { pythonRegex } from "../parity/regex.ts";
import { comparable, tree } from "../slice-router/host-shape/tree.ts";
import { fixture, follow } from "./escalate-autonomous-fixture.process.test.ts";

const tailCases: [string, string[], string[]][] = [
  [
    "same-provider",
    [
      "--current",
      "claude:claude-sonnet-5-5@xhigh",
      "--available",
      "claude:claude-sonnet-5-5,claude:claude-opus-5-5,antigravity:gemini-4-neon",
    ],
    [],
  ],
  [
    "cross-provider",
    [
      "--current",
      "codex:gpt-6-2-sol@xhigh",
      "--available",
      "codex:gpt-6-2-sol,codex:gpt-6-1-terra,antigravity:gemini-4-neon",
    ],
    [],
  ],
  [
    "no-higher",
    [
      "--current",
      "antigravity:gemini-4-neon@xhigh",
      "--available",
      "antigravity:gemini-4-neon,claude:claude-opus-5-5,codex:gpt-6-2-sol",
    ],
    [],
  ],
  [
    "emergency",
    [
      "--current",
      "claude:claude-opus-5-5@xhigh",
      "--available",
      "claude:claude-opus-5-5,codex:gpt-6-2-sol",
    ],
    [],
  ],
  [
    "reviewer-independent",
    [
      "--role",
      "reviewer",
      "--current",
      "claude:claude-sonnet-5-5@xhigh",
      "--available",
      "claude:claude-sonnet-5-5,claude:claude-opus-5-5,antigravity:gemini-4-neon",
      "--implementer",
      "claude:claude-opus-5-5",
    ],
    [],
  ],
  [
    "reviewer-emergency",
    [
      "--role",
      "reviewer",
      "--current",
      "claude:claude-sonnet-5-5@xhigh",
      "--available",
      "claude:claude-sonnet-5-5,claude:claude-opus-5-5",
      "--implementer",
      "claude-opus-5-5",
    ],
    [],
  ],
  [
    "reviewer-order1",
    [
      "--role",
      "reviewer",
      "--current",
      "claude:claude-opus-5-5@high",
      "--available",
      "claude:claude-opus-5-5,codex:gpt-6-2-sol",
      "--implementer",
      "claude-opus-5-5",
    ],
    [],
  ],
  [
    "reviewer-order2",
    [
      "--role",
      "reviewer",
      "--current",
      "claude:claude-sonnet-5-5@xhigh",
      "--available",
      "claude:claude-opus-5-5,claude:claude-sonnet-5-5,codex:gpt-6-2-sol",
      "--implementer",
      "claude-haiku-5-5",
    ],
    [],
  ],
  [
    "orchestrator-ladder",
    [
      "--role",
      "orchestrator",
      "--coordination",
      "2",
      "--current",
      "antigravity:gemini-4-argon@high",
      "--available",
      "antigravity:gemini-4-argon,antigravity:gemini-4-neon,claudeAgent:claude-opus-5-5",
      "--cause",
      "status",
      "--complexity",
      "hard",
    ],
    ["--risk"],
  ],
  [
    "orchestrator-cross",
    [
      "--role",
      "orchestrator",
      "--coordination",
      "2",
      "--current",
      "antigravity:gemini-4-argon@high",
      "--available",
      "antigravity:gemini-4-argon,codex:gpt-6-2-sol",
    ],
    ["--risk", "--complexity"],
  ],
  [
    "unrated",
    [
      "--current",
      "claude:claude-fable-5-2@high",
      "--available",
      "claude:claude-fable-5-2,claude:claude-sonnet-5-5",
    ],
    [],
  ],
  [
    "unrated-effort",
    [
      "--current",
      "antigravity:gemini-4-argon@medium",
      "--available",
      "antigravity:gemini-4-argon,antigravity:gemini-4-hydrogen",
    ],
    [],
  ],
  [
    "case",
    [
      "--current",
      "Codex:gpt-6-2-sol@medium",
      "--available",
      "codex:gpt-6.2-sol,claude:claude-opus-5-5",
      "--dry-run",
    ],
    [],
  ],
  [
    "suffix",
    [
      "--available",
      "codex:gpt-6-2-sol,pool-a:vendor/gpt-6-2-sol",
      "--approved",
      "--to",
      "pool-a:vendor/gpt-6-2-sol@high",
    ],
    [],
  ],
  ["role-input", ["--coordination", "1", "--implementer", "gpt-6-2-sol", "--dry-run"], []],
  ["missing-findings", ["--cause", "findings"], []],
];
tailCases.push(
  ["capacity-two", ["--dry-run"], []],
  ["capacity-only", ["--available", "codex:gpt-6-2-sol", "--dry-run"], []],
  [
    "capacity-approved",
    [
      "--available",
      "codex:gpt-6-2-sol",
      "--dry-run",
      "--approved",
      "--to",
      "codex:gpt-6-2-sol@high",
    ],
    [],
  ],
  ["cap", [], []],
  ["exhausted", ["--available", "codex:gpt-6-2-sol,antigravity:gemini-4-neon"], []],
  [
    "grant",
    [
      "--current",
      "codex:gpt-6-2-sol@xhigh",
      "--available",
      "codex:gpt-6-2-sol,claudeAgent:claude-opus-5-5",
      "--complexity",
      "frontier",
      "--risk",
      "medium",
      "--dry-run",
    ],
    [],
  ],
  [
    "offer-route",
    [
      "--current",
      "pool-a:vendor-b/gpt-6-2-sol@medium",
      "--available",
      "pool-a:vendor-a/gpt-6-2-sol,pool-a:vendor-b/gpt-6-2-sol",
    ],
    [],
  ],
  [
    "emergency-astra",
    [
      "--current",
      "antigravity:gemini-4-neon@xhigh",
      "--available",
      "antigravity:gemini-4-neon,codex:gpt-6-2-astra",
    ],
    [],
  ],
  [
    "unrated-astra",
    [
      "--current",
      "codex:gpt-6-2-astra@xhigh",
      "--available",
      "codex:gpt-6-2-astra,codex:gpt-6-luna",
      "--complexity",
      "trivial",
    ],
    [],
  ],
  [
    "unrated-orchestrator",
    [
      "--role",
      "orchestrator",
      "--coordination",
      "0",
      "--current",
      "antigravity:gemini-pro-orchestrator-neon@high",
      "--available",
      "antigravity:gemini-pro-orchestrator-neon,antigravity:gemini-4-hydrogen",
    ],
    ["--risk", "--complexity"],
  ],
  [
    "orchestrator-cap",
    [
      "--role",
      "orchestrator",
      "--coordination",
      "2",
      "--current",
      "antigravity:gemini-4-neon@high",
      "--available",
      "antigravity:gemini-4-neon,claudeAgent:claude-opus-5-5",
    ],
    ["--risk", "--complexity"],
  ],
  [
    "case-approved",
    [
      "--current",
      "Codex:gpt-6-2-sol@medium",
      "--available",
      "codex:gpt-6.2-sol,claude:claude-opus-5-5",
      "--dry-run",
      "--approved",
      "--to",
      "CODEX:gpt-6-2-sol@high",
    ],
    [],
  ],
  [
    "approved-cross",
    [
      "--role",
      "orchestrator",
      "--coordination",
      "2",
      "--current",
      "antigravity:gemini-4-argon@high",
      "--available",
      "antigravity:gemini-4-argon,codex:gpt-6-2-sol",
      "--cause",
      "status",
      "--approved",
      "--to",
      "codex:gpt-6-2-sol@medium",
    ],
    ["--risk", "--complexity"],
  ],
);
const modelSteps = new Set([
  "same-provider",
  "cross-provider",
  "no-higher",
  "reviewer-independent",
  "reviewer-order2",
  "unrated-effort",
  "capacity-only",
  "grant",
]);

const outOfScope: Record<string, string> = {
  emergency: "emergency escalation needs Python",
  "emergency-astra": "emergency escalation needs Python",
  "reviewer-emergency": "emergency escalation needs Python",
  unrated: "the next model needs Python: unrated current rung",
  "unrated-astra": "the next model needs Python: unrated current rung",
};

const reasons: Record<string, string> = {
  "orchestrator-ladder": "escalation role inputs need Python",
  "orchestrator-cross": "the next model or unrated rung needs Python",
  "orchestrator-cap": "the next model or unrated rung needs Python",
  "unrated-orchestrator": "escalation model route needs Python",
  case: "escalation model route needs Python",
  "case-approved": "escalation model route needs Python",
  suffix: "approved escalation route needs Python",
  "role-input": "escalation role inputs need Python",
  "missing-findings": "escalation role inputs need Python",
  cap: "the escalation cap records a friction signal",
  "offer-route": "escalation model route needs Python",
};

function prepareTail(box: string, name: string, now: number): string {
  const assets = join(box, "home/.config/agent-orchestration/assets.yaml");
  const ledger = join(box, "home/.config/agent-orchestration/ledger.jsonl");
  writeFileSync(
    assets,
    readFileSync(assets, "utf8").replace(
      "followups:",
      "  - id: antigravity\n    status: ok\n  - id: claudeAgent\n    status: ok\nfollowups:",
    ),
  );
  let until = "";
  if (name.startsWith("capacity")) {
    until = new Date(now + 295000).toISOString().slice(0, 19) + "+00:00";
    const row = {
      event: "capacity",
      ts: new Date(now).toISOString(),
      provider: "codex",
      model: "gpt-6-2-sol",
      step: 0,
      until,
    };
    writeFileSync(ledger, readFileSync(ledger, "utf8") + JSON.stringify(row) + "\n");
  }
  if (name === "cap") {
    const row = JSON.stringify({
      event: "escalate",
      repo: "orchard",
      ref: "item-7",
      role: "implementer",
      from: "codex:gpt-6-2-sol@low",
      to: "codex:gpt-6-2-sol@medium",
      cause: "rework",
    });
    writeFileSync(ledger, readFileSync(ledger, "utf8") + row + "\n" + row + "\n");
  }
  let content = readFileSync(assets, "utf8");
  if (name === "exhausted")
    content = content.replace(
      "policy: spend-first\n    status: ok",
      "policy: spend-first\n    status: exhausted\n    exhausted_until: 2099-01-01T00:00:00Z",
    );
  if (name === "grant")
    content = content.replace(
      "preferences:",
      "preferences:\n  approved_emergency: [gpt-6-2-sol@max]",
    );
  if (name === "offer-route")
    content = content.replace("followups:", "  - id: pool-a\n    status: ok\nfollowups:");
  writeFileSync(assets, content);
  return until;
}

function assertRecorded(
  ledger: string,
  before: string,
  role: string,
  from: string,
  to: string,
  cause: string,
  approved: boolean,
) {
  const after = readFileSync(ledger, "utf8");
  assert.ok(after.startsWith(before));
  const rows = after
    .slice(before.length)
    .trim()
    .split("\n")
    .map((row: string) => JSON.parse(row) as Record<string, unknown>);
  assert.equal(rows.length, 2);
  const receipt = rows[0];
  assert.ok(receipt);
  assert.match(String(receipt.ts), pythonRegex(String.raw`^\d{4}-\d\d-\d\dT`));
  assert.match(String(receipt.idempotency_key), pythonRegex("^[a-f0-9]{32}$"));
  assert.match(String(receipt.skill_version), pythonRegex(String.raw`^\d+\.\d+\.\d+`));
  delete receipt.ts;
  delete receipt.idempotency_key;
  delete receipt.skill_version;
  const provider = to.split(":")[0];
  assert.deepEqual(receipt, {
    event: "select-receipt",
    repo: "orchard",
    ref: "item-7",
    run_id: "escalation-test",
    role,
    complexity: role === "orchestrator" ? null : "standard",
    risk: role === "orchestrator" ? null : "low",
    rubric: null,
    rung: to,
    service_tier: "default",
    candidates: [to],
    provider_instance: provider,
    score_breakdown: { [to]: { capability: provider === "codex" ? 52.68 : 55 } },
    provisional: false,
    ...(role === "orchestrator" ? {} : { task_shape: { touches_high_risk: false } }),
    escalation: true,
    ref_identity: { version: 1, kind: "local", namespace: "orchard", local_id: "item-7" },
    host_id: "0123456789abcdef0123456789abcdef",
  });
  const row = rows[1];
  assert.ok(row);
  assert.match(String(row.ts), pythonRegex(String.raw`^\d{4}-\d\d-\d\dT`));
  assert.match(String(row.idempotency_key), pythonRegex("^[a-f0-9]{32}$"));
  assert.match(String(row.skill_version), pythonRegex(String.raw`^\d+\.\d+\.\d+`));
  delete row.ts;
  delete row.idempotency_key;
  delete row.skill_version;
  assert.deepEqual(row, {
    event: "escalate",
    repo: "orchard",
    role,
    ref: "item-7",
    from,
    to,
    cause,
    ...(approved ? { approved: true } : {}),
    ref_identity: { version: 1, kind: "local", namespace: "orchard", local_id: "item-7" },
    host_id: "0123456789abcdef0123456789abcdef",
  });
}

function assertTailAnswer(
  name: string,
  result: ReturnType<ReturnType<typeof fixture>["run"]>,
  until: string,
) {
  if (reasons[name] !== undefined) {
    assert.deepEqual(result, { status: "defer", reason: reasons[name] });
    return;
  }
  const capacity = "note: codex:gpt-6-2-sol: capacity backoff (5m remaining)\n";
  const answers: Record<string, [number, string]> = {
    "capacity-two": [
      0,
      `${capacity}escalate: implementer codex/gpt-6-2-sol @ medium -> claude/claude-opus-5-5 @ xhigh (cause rework; escalation 1 of 2)\nnote: dry run: nothing logged\naction: switch the implementer in place to claude/claude-opus-5-5 @ xhigh (references/harnesses.md, Switch model in place) and continue; re-review after the change\n`,
    ],
    "capacity-approved": [
      3,
      `${capacity}action: wait for capacity backoff until ${until} (5m remaining), then rerun escalate\n`,
    ],
    "reviewer-order1": [
      0,
      `escalate: reviewer claude/claude-opus-5-5 @ high -> codex/gpt-6-2-sol @ medium (cause rework; escalation 1 of 2)\naction: switch the reviewer in place to codex/gpt-6-2-sol @ medium (references/harnesses.md, Switch model in place)${follow}\n`,
    ],
    exhausted: [
      0,
      `escalate: implementer codex/gpt-6-2-sol @ medium -> antigravity/gemini-4-neon @ medium (cause rework; escalation 1 of 2)\naction: switch the implementer in place to antigravity/gemini-4-neon @ medium (references/harnesses.md, Switch model in place)${follow}\n`,
    ],
    "approved-cross": [
      0,
      `escalate: orchestrator antigravity/gemini-4-argon @ high -> codex/gpt-6-2-sol @ medium (cause status; escalation 1 of 2; approved)\naction: at this phase boundary switch the orchestrator in place to codex/gpt-6-2-sol @ medium (references/harnesses.md, Switch model in place)${follow}\n`,
    ],
  };
  const answer = answers[name];
  assert.ok(answer, name);
  assert.deepEqual(result, {
    status: "handled",
    exitCode: answer[0],
    stdout: answer[1],
    stderr: "",
  });
}

for (const [name, args, omit] of tailCases)
  void test(`tail: ${name}`, (t) => {
    const { box, ledger, run, observed, oracle } = fixture(t);
    const now = Date.now();
    const prepare = () => prepareTail(box, name, now);
    const until = prepare();
    if (modelSteps.has(name)) {
      const actual = observed(args, omit);
      const expected = oracle(args, omit, prepare);
      assert.deepEqual(actual.outcome, expected.outcome);
      assert.deepEqual(comparable(actual, true).files, comparable(expected, true).files);
      return;
    }
    const deferred = outOfScope[name];
    if (deferred !== undefined) {
      const before = tree(box);
      assert.deepEqual(run(args, omit), { status: "defer", reason: deferred });
      assert.deepEqual(tree(box), before);
      const { outcome } = oracle(args, omit, prepare);
      assert.equal(outcome.code, 3, outcome.stdout);
      assert.equal(outcome.stderr, "");
      assert.ok(
        outcome.stdout.includes(
          name.startsWith("unrated")
            ? "no rated score"
            : "only emergency models or efforts are higher",
        ),
        outcome.stdout,
      );
      return;
    }
    const before = tree(box);
    const priorLedger = readFileSync(ledger, "utf8");
    const result = run(args, omit);
    assertTailAnswer(name, result, until);
    if (name === "reviewer-order1")
      assertRecorded(
        ledger,
        priorLedger,
        "reviewer",
        "claude:claude-opus-5-5@high",
        "codex:gpt-6-2-sol@medium",
        "rework",
        false,
      );
    else if (name === "exhausted")
      assertRecorded(
        ledger,
        priorLedger,
        "implementer",
        "codex:gpt-6-2-sol@medium",
        "antigravity:gemini-4-neon@medium",
        "rework",
        false,
      );
    else if (name === "approved-cross")
      assertRecorded(
        ledger,
        priorLedger,
        "orchestrator",
        "antigravity:gemini-4-argon@high",
        "codex:gpt-6-2-sol@medium",
        "status",
        true,
      );
    else assert.deepEqual(tree(box), before);
  });
