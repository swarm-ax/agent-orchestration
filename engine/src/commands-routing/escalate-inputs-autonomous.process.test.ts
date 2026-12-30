import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

import { pythonRegex } from "../parity/regex.ts";
import {
  argsOf,
  ledgerName,
  ledgerRow,
  pool,
  pref,
  replace,
  runCases,
  sandbox,
  type Case,
  type Edit,
} from "./escalate-harness.process.test.ts";

const all =
  (...edits: Edit[]): Edit =>
  (config) => {
    for (const edit of edits) edit(config);
  };
const spent = ledgerRow({ event: "escalate", role: "implementer" });

runCases([
  {
    name: "reviewers ignore a supplied coordination value",
    flags: { "--role": "reviewer", "--implementer": "claude-opus-5-5", "--coordination": "2" },
    append: ["--dry-run"],
    says: "note: ignored for --role reviewer: --coordination",
  },
  {
    name: "orchestrator approval names ignored cross-role inputs",
    flags: {
      "--role": "orchestrator",
      "--coordination": "1",
      "--risk": "high",
      "--implementer": "gpt-6-2-sol",
    },
    append: ["--approved", "--to", "codex:gpt-6-2-sol@high"],
    says: "note: ignored for --role orchestrator: --complexity, --risk, --implementer",
  },
  {
    name: "omitted findings are derived from blocking review findings",
    edit: ledgerRow({
      event: "review-round",
      run_id: "last-review",
      result: "findings",
      implementer: "gpt-6-2-sol",
      finding_classes: { security: 3 },
    }),
    flags: { "--cause": "findings" },
    says: "cause findings; escalation 1 of 2",
  },
  {
    name: "a derived finding count outside the native integer range defers",
    edit: ledgerRow({
      event: "review-round",
      run_id: "large-review",
      result: "findings",
      implementer: "gpt-6-2-sol",
      finding_classes: { security: 2 ** 53 },
    }),
    flags: { "--cause": "findings" },
    reason: "cached number",
  },
  {
    name: "derived findings ignore rounds before the last implementer escalation",
    edit: all(
      ledgerRow({
        event: "review-round",
        run_id: "last-review",
        result: "findings",
        implementer: "gpt-6-2-sol",
        finding_classes: { security: 5 },
      }),
      spent,
    ),
    flags: { "--cause": "findings" },
    quiet: true,
    says: "findings below threshold: 0 < 3",
  },
  {
    name: "a configured ledger needs neither plans nor a local catalog to answer the cap",
    edit: all(spent, spent, (config) => {
      rmSync(join(config, "plans"), { recursive: true });
      rmSync(join(config, "catalog.local.yaml"));
    }),
    append: ["--dry-run"],
    quiet: true,
    code: 3,
    says: "escalation cap reached (2 of 2)",
  },
  {
    name: "the escalation cap uses the project's ask action",
    edit: all(
      pref("escalation: {max: 0}"),
      replace(
        "../../../orchard/.agents/orchestration.md",
        "- Land: queue",
        '- Land: queue\n- Review-options: {"on_cap": "ask"}',
      ),
    ),
    code: 3,
    says: "action: report it to the user with the evidence",
  },
]);

const autonomousRefusals: (Case & { stdout: string })[] = [
  {
    name: "review independence",
    flags: { "--role": "reviewer", "--implementer": "claude-opus-5-5" },
    append: ["--approved", "--to", "claude:claude-opus-5-5@xhigh"],
    code: 1,
    stdout:
      "error: --to is the implementer's model or cannot establish independence\naction: fix --to (an independent model) and rerun escalate\n",
  },
  {
    name: "grant required",
    append: ["--approved", "--to", "codex:gpt-6-2-sol@max"],
    code: 3,
    stdout:
      "action: activate the user-approved preferences.approved_emergency grant for gpt-6-2-sol@max; rerun escalate with the same --approved --to, then verify with dispatch-check --selection using the printed ID\n",
  },
  {
    name: "effort unavailable",
    edit: pool("efforts: [low, medium]"),
    append: ["--approved", "--to", "codex:gpt-6-2-sol@high"],
    code: 1,
    stdout:
      "error: --to is unavailable under current selection policy\naction: fix --to (an eligible offered model and effort) and rerun escalate\n",
  },
  {
    name: "recorded review hold",
    edit: ledgerRow({ event: "review-cap", decision: "close-and-redesign" }),
    flags: { "--coordination": "0" },
    code: 3,
    stdout: "action: run orch.py review-round --cap --ref item-7 --repo-name orchard\n",
  },
];

for (const spec of autonomousRefusals)
  void test(`native escalation answers ${spec.name} without Python`, (t) => {
    const { engine, files } = sandbox(t, spec.edit);
    const before = files();
    assert.deepEqual(engine(argsOf(spec)), {
      status: "handled",
      exitCode: spec.code,
      stdout: spec.stdout,
      stderr: "",
    });
    assert.deepEqual(files(), before);
  });

void test("native escalation caps legacy rows and writes exactly one friction signal without Python", (t) => {
  const { engine, files } = sandbox(t, (config) => {
    spent(config);
    spent(config);
    ledgerRow({ event: "escalate", role: "reviewer" })(config);
  });
  const before = files()[ledgerName] ?? "";
  const result = engine(argsOf({ name: "" }));
  assert.deepEqual(result, {
    status: "handled",
    exitCode: 3,
    stdout:
      'escalation cap reached (2 of 2) for item-7\naction: close or park the PR, keep the base behavior, and file a redesign issue with the round evidence, then run orch.py log --event friction --repo orchard --ref item-7 --note "redesign: $REDESIGN_REF"\n',
    stderr: "",
  });
  const after = files()[ledgerName] ?? "";
  assert.ok(after.startsWith(before));
  const written: unknown = JSON.parse(after.slice(before.length));
  assert.match(
    JSON.stringify(written),
    pythonRegex(
      String.raw`^\{"event":"friction","signature":"cap:escalate:implementer","source":"escalate","ts":"[^"]+","repo":"orchard","ref":"item-7","category":"unknown","severity":"P3","component":"skill:agent-orchestration","note":"cap:escalate:implementer",`,
    ),
  );
});
