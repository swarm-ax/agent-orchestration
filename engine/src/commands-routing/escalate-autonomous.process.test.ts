import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test, { type TestContext } from "node:test";

import { pythonRegex } from "../parity/regex.ts";
import { dispatchSliceA } from "../slice-router/entry.ts";
import { buildHost, guardDefer, tree } from "../slice-router/host-shape/tree.ts";

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(process.env.TMPDIR ?? "/tmp", "escalate-autonomous-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const box = join(dir, "box");
  const home = join(box, "home");
  const cwd = join(box, "orchard");
  writeFileSync(join(dir, "gh"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  const path = `${dir}:${process.env.PATH ?? ""}`;
  buildHost(box, new Date().toISOString(), path);
  const ledger = join(home, ".config/agent-orchestration/ledger.jsonl");
  const env = {
    HOME: home,
    PATH: path,
    T3CODE_THREAD_ID: "t-1",
    AO_LEDGER_CACHE: "0",
    AO_LEDGER_INDEX: "0",
    _AO_HANDED_OFF: "1",
  };
  const run = (extra: string[] = []) => {
    const argv = [
      "--role",
      "implementer",
      "--ref",
      "item-7",
      "--current",
      "codex:gpt-6-2-sol@medium",
      "--cause",
      "rework",
      "--complexity",
      "standard",
      "--risk",
      "low",
      "--available",
      "claude:claude-opus-5-5,codex:gpt-6-2-sol",
      "--run-id",
      "escalation-test",
      ...extra,
    ];
    return guardDefer(["escalate", ...argv], () =>
      dispatchSliceA("escalate", argv, {
        cwd,
        route: {
          assets: { preferences: { runtime: { engine: "ts" } } },
          env,
          nativeAvailable: true,
          nodeAvailable: true,
        },
      }),
    );
  };
  return { box, ledger, run };
}

const line = "escalate: implementer codex/gpt-6-2-sol @ medium -> codex/gpt-6-2-sol @ high";
const action =
  "action: switch the implementer in place to codex/gpt-6-2-sol @ high (references/harnesses.md, Switch model in place)";
const follow =
  '; verify with orch.py dispatch-check --selection escalation-test --ref item-7 --resumed --observed "$DISPATCH_OBSERVATION"; continue and re-review after the change';

for (const [cause, extra] of [
  ["rework", []],
  ["findings", ["--cause", "findings", "--findings", "3"]],
  ["status", ["--cause", "status"]],
] as const) {
  void test(`same-model effort step records ${cause}`, (t) => {
    const { ledger, run } = fixture(t);
    const before = readFileSync(ledger, "utf8");
    assert.deepEqual(run([...extra]), {
      status: "handled",
      exitCode: 0,
      stdout: `${line} (cause ${cause}; escalation 1 of 2)\n${action}${follow}\n`,
      stderr: "",
    });
    const after = readFileSync(ledger, "utf8");
    assert.ok(after.startsWith(before));
    const rows: Record<string, unknown>[] = after
      .slice(before.length)
      .trim()
      .split("\n")
      .map((row: string) => JSON.parse(row) as Record<string, unknown>);
    assert.equal(rows.length, 2);
    const receipt = rows[0];
    assert.ok(receipt);
    assert.equal(receipt.event, "select-receipt");
    assert.equal(receipt.rung, "codex:gpt-6-2-sol@high");
    assert.equal(receipt.run_id, "escalation-test");
    assert.equal(receipt.escalation, true);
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
      role: "implementer",
      ref: "item-7",
      from: "codex:gpt-6-2-sol@medium",
      to: "codex:gpt-6-2-sol@high",
      cause,
      ...(cause === "findings" ? { findings: 3 } : {}),
      ref_identity: { version: 1, kind: "local", namespace: "orchard", local_id: "item-7" },
      host_id: "0123456789abcdef0123456789abcdef",
    });
  });
}

void test("dry run prints the switch and leaves every file unchanged", (t) => {
  const { box, run } = fixture(t);
  const before = tree(box);
  assert.deepEqual(run(["--dry-run"]), {
    status: "handled",
    exitCode: 0,
    stdout: `${line} (cause rework; escalation 1 of 2)\nnote: dry run: nothing logged\n${action} and continue; re-review after the change\n`,
    stderr: "",
  });
  assert.deepEqual(tree(box), before);
});

for (const [threshold, findings] of [
  [3, 2],
  [5, 4],
] as const) {
  void test(`findings ${findings} below threshold ${threshold} leave no writes`, (t) => {
    const { box, run } = fixture(t);
    if (threshold === 5) {
      const assets = join(box, "home/.config/agent-orchestration/assets.yaml");
      writeFileSync(
        assets,
        readFileSync(assets, "utf8").replace(
          "preferences:",
          "preferences:\n  escalation: {findings: 5, max: 2}",
        ),
      );
    }
    const before = tree(box);
    assert.deepEqual(run(["--cause", "findings", "--findings", String(findings)]), {
      status: "handled",
      exitCode: 0,
      stdout: `action: no escalation (findings below threshold: ${findings} < ${threshold}); continue on codex/gpt-6-2-sol @ medium\n`,
      stderr: "",
    });
    assert.deepEqual(tree(box), before);
  });
}

void test("approved same-model higher effort is recorded as approved", (t) => {
  const { ledger, run } = fixture(t);
  const before = readFileSync(ledger, "utf8");
  assert.deepEqual(run(["--approved", "--to", "codex:gpt-6-2-sol@high"]), {
    status: "handled",
    exitCode: 0,
    stdout: `${line} (cause rework; escalation 1 of 2; approved)\n${action}${follow}\n`,
    stderr: "",
  });
  const added = readFileSync(ledger, "utf8")
    .slice(before.length)
    .trim()
    .split("\n")
    .map((text: string) => JSON.parse(text) as Record<string, unknown>);
  assert.equal(added.length, 2);
  assert.equal(added[0]?.event, "select-receipt");
  const row = added[1];
  assert.ok(row);
  assert.equal(row.event, "escalate");
  assert.equal(row.from, "codex:gpt-6-2-sol@medium");
  assert.equal(row.to, "codex:gpt-6-2-sol@high");
  assert.equal(row.approved, true);
  assert.equal(row.cause, "rework");
});

for (const [target, problem, fix] of [
  [
    "codex:gpt-6-2-sol@low",
    "--to scores 40.55, not above the current 52.68",
    "--to (a rung scoring above --current)",
  ],
  [
    "nowhere:claude-opus-5-5@xhigh",
    "--to pair does not match current discovery",
    "--to (an exact provider:model@effort from --available)",
  ],
] as const) {
  void test(`approved target ${target} is refused without a write`, (t) => {
    const { box, run } = fixture(t);
    const before = tree(box);
    assert.deepEqual(run(["--approved", "--to", target]), {
      status: "handled",
      exitCode: 1,
      stdout: `error: ${problem}\naction: fix ${fix} and rerun escalate\n`,
      stderr: "",
    });
    assert.deepEqual(tree(box), before);
  });
}
