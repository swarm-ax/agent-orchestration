import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { fixture, pythonSelect } from "../../tooling/parity/select-journal-fixture.ts";
import { runSelect } from "./entry.ts";
import { compare, plain, type Case } from "./select-sandbox.process.test.ts";

const offer = "codex:gpt-6-2-sol";
const work = ["--role", "implementer", "--complexity", "standard", "--risk", "low"];
const orchestrator = ["--role", "orchestrator", "--coordination", "1"];
const rung = ["--override", offer + "@high"];
const reason = ["--reason", "Use the reviewed alternative"];
const row = (name: string, options: string[], python?: string): Case => ({
  name,
  args: ["--available", offer, ...options],
  assets: plain,
  git: true,
  ...(python === undefined ? {} : { python }),
});
const bad = Array.from({ length: 12 }, (_, i) => "broken" + i).join(",");

await compare(
  [
    {
      ...row("full removes the malformed offer cap", ["--full"], "broken11"),
      args: ["--available", bad, "--full"],
    },
    row("full preserves a role refusal", ["--full", "--role", "reviewer"], "required for --role"),
    row("fail-on-low preserves a role refusal", ["--fail-on-low"], "are required for --role"),
    row("fail-on-low with only good pools", [...work, "--fail-on-low"], "action: dispatch "),
    ...["proceed", "defer", "ask"].map((mode) =>
      row("fallback " + mode, [...work, "--fallback=" + mode], "action: dispatch "),
    ),
    ...["stage", "wait", "proceed"].map((mode) =>
      row("below-tier " + mode, [...work, "--below-tier", mode], "action: dispatch "),
    ),
    row(
      "orchestrator ignores fallback",
      [...orchestrator, "--fallback=ask"],
      "note: ignored for --role orchestrator: --fallback\n",
    ),
    row(
      "orchestrator ignores below-tier",
      [...orchestrator, "--below-tier=wait"],
      "note: ignored for --role orchestrator: --below-tier\n",
    ),
    row(
      "orchestrator reports ignored options in declaration order",
      [...orchestrator, "--below-tier=wait", "--fallback=ask", "--risk=high", "--complexity=hard"],
      "note: ignored for --role orchestrator: --complexity, --risk, --fallback, --below-tier\n",
    ),
    row("override without reason", [...work, ...rung], "with both --override"),
    row("reason without override", [...work, ...reason], "with both --override"),
    row("override with a blank reason", [...work, ...rung, "--reason=  "], "with both --override"),
    row(
      "override with a phase",
      [...work, ...rung, ...reason, "--phase=plan", "--current=" + offer + "@medium"],
      "without --phase and --current",
    ),
  ],
  [
    row("full detail for a dispatch", [...work, "--full"], "implementer: "),
    { ...row("full detail without assets", ["--full"], "[note] no assets file"), assets: null },
    {
      ...row("fail-on-low with a low pool", [...work, "--fail-on-low"], "action:"),
      assets: plain.replaceAll("status: ok", "status: low"),
    },
    row("override could record a receipt", [...work, ...rung, ...reason], "override recorded"),
    row("malformed override", [...work, "--override=bad", ...reason], "valid effort"),
    row("fallback with UI preference", [...work, "--ui", "--fallback=ask"], "action:"),
    row("below-tier with high risk", [...work, "--risk=high", "--below-tier=wait"], "action:"),
    row("fallback typo", [...work, "--fallback=askk"], "did you mean 'ask'"),
    row("unknown below-tier choice", [...work, "--below-tier=invalid"], "invalid choice:"),
    row("missing fallback choice", [...work, "--fallback"], "expected one argument"),
    row("explicit value for full switch", ["--full=yes"], "ignored explicit argument"),
    row("ambiguous spelling with another option", ["--full", "--fa"], "ambiguous option:"),
    row(
      "unported option alongside a valid flag",
      [...work, "--fallback=ask", "--paths", "src"],
      "action: dispatch ",
    ),
    row("help alongside an override", [...rung, "--help"], "record a rung override"),
  ],
);

await test("tracked override matches Python and writes the override receipt", () =>
  fixture((box) => {
    const args = [
      "--available",
      offer,
      ...work,
      ...rung,
      ...reason,
      "--ref",
      "seed",
      "--run-id",
      "turn-1",
    ];
    const native = runSelect(args, box.env);
    assert.equal(native.kind, "handled");
    assert.equal(native.exitCode, 0);
    const nativeReceipt = JSON.parse(readFileSync(box.ledger, "utf8")) as Record<string, unknown>;
    assert.equal(nativeReceipt.override, true);
    assert.equal(nativeReceipt.override_reason, "Use the reviewed alternative");
    assert.equal(nativeReceipt.pre_override_pick, offer + "@low");
    fixture((other) => {
      const oracle = pythonSelect(other, args);
      assert.equal(oracle.status, 0, oracle.stdout + oracle.stderr);
      assert.equal(native.stdout, oracle.stdout);
      assert.equal(native.stderr, oracle.stderr);
    });
  }));

await test("ineligible tracked override defers before any native lock or receipt write", () =>
  fixture((box) => {
    const args = [
      "--available",
      offer,
      ...work,
      "--override",
      "claude:claude-opus-5-5@high",
      ...reason,
      "--ref",
      "seed",
      "--run-id",
      "turn-2",
    ];
    const before = readFileSync(box.ledger);
    const native = runSelect(args, {
      ...box.env,
      selectHooks: { beforeLock: () => assert.fail("select acquired a lock") },
    });
    assert.deepEqual(native, { kind: "defer", reason: "override target needs Python" });
    assert.deepEqual(readFileSync(box.ledger), before);
    const oracle = pythonSelect(box, args);
    assert.equal(oracle.status, 1);
    assert.ok(oracle.stdout.includes("override rejected"));
  }));
