import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import test from "node:test";

import { fixture, pythonSelect } from "../../tooling/parity/select-journal-fixture.ts";
import { guardDefer } from "../../tooling/parity/write-guard.ts";
import { runSelect } from "./entry.ts";

const base = [
  "--override",
  "codex:gpt-6-2-sol@medium",
  "--reason",
  "trial",
  "--ref",
  "item-7",
  "--complexity",
  "standard",
  "--risk",
  "low",
  "--available",
  "claude:claude-opus-5-5,codex:gpt-6-2-sol",
  "--run-id",
  "override-test",
];

await test("tracked override matches Python output and receipt", () =>
  fixture((box) => {
    const result = guardDefer(["select", ...base], () => runSelect(base, box.env));
    assert.equal(result.kind, "handled");
    const rows = readFileSync(box.ledger, "utf8");
    fixture((other) => {
      const oracle = pythonSelect(other, base);
      assert.equal(result.exitCode, oracle.status, oracle.stdout + oracle.stderr);
      assert.equal(result.stdout, oracle.stdout);
      assert.equal(result.stderr, oracle.stderr);
      const clean = (s: string) =>
        s
          .trim()
          .split("\n")
          .map((line) => {
            const row = JSON.parse(line) as Record<string, unknown>;
            delete row.ts;
            delete row.idempotency_key;
            return row;
          });
      assert.deepEqual(clean(rows), clean(readFileSync(other.ledger, "utf8")));
      assert.ok(result.stdout.includes("advisory: override recorded"));
    });
  }));

await test("F1: inactive scoped alias cannot bypass avoid policy", () =>
  fixture((box) => {
    writeFileSync(
      box.env.assetsPath,
      "version: 1\npreferences:\n  pay_per_use: never\nproviders:\n  - id: claude\n    status: ok\n  - id: codex\n    status: ok\n    policy: avoid\n    aliases: {t3: [twig]}\n",
    );
    const args = [...base];
    args.splice(args.indexOf("--run-id"), 2);
    args[1] = "twig:gpt-6-2-sol@medium";
    args[args.indexOf("--available") + 1] = "claude:claude-opus-5-5,twig:gpt-6-2-sol";
    const env = { ...box.env.env };
    delete env.T3CODE_THREAD_ID;
    delete env.CODEX_THREAD_ID;
    delete env.AGENT_ORCHESTRATION_HARNESS;
    const before = readFileSync(box.ledger);
    let locked = false;
    const result = guardDefer(["select", ...args], () =>
      runSelect(args, {
        ...box.env,
        env,
        selectHooks: {
          beforeLock: () => {
            locked = true;
            throw new Error("unexpected lock");
          },
        },
      }),
    );
    assert.equal(locked, false, "override must not lock");
    assert.equal(result.kind, "defer");
    assert.deepEqual(readFileSync(box.ledger), before);
    const oracle = pythonSelect({ ...box, env: { ...box.env, env } }, args);
    assert.notEqual(oracle.status, 0, oracle.stdout);
    assert.deepEqual(readFileSync(box.ledger), before);
  }));

for (const [name, mutate, assets] of [
  [
    "policy excluded",
    (args: string[]) => args,
    "version: 1\nproviders:\n  - id: claude\n    status: ok\n  - id: codex\n    status: ok\n    policy: avoid\n",
  ],
  [
    "invalid rung",
    (args: string[]) => {
      args[1] = "codex:gpt-6-2-sol@invalid";
      return args;
    },
    "",
  ],
  [
    "missing reason",
    (args: string[]) => {
      args.splice(args.indexOf("--reason"), 2);
      return args;
    },
    "",
  ],
  [
    "reviewer override",
    (args: string[]) => [...args, "--role", "reviewer", "--implementer", "claude-opus-5-5"],
    "",
  ],
  ["orchestrator override", (args: string[]) => [...args, "--role", "orchestrator"], ""],
] as const) {
  await test(`${name} refuses or defers before locking`, () =>
    fixture((box) => {
      if (assets) writeFileSync(box.env.assetsPath, assets);
      const args = mutate([...base]);
      const before = readFileSync(box.ledger);
      let locked = false;
      const result = guardDefer(["select", ...args], () =>
        runSelect(args, {
          ...box.env,
          selectHooks: {
            beforeLock: () => {
              locked = true;
              throw new Error("unexpected lock");
            },
          },
        }),
      );
      assert.equal(locked, false, "override must not lock");
      assert.ok(result.kind === "defer" || result.exitCode !== 0);
      assert.deepEqual(readFileSync(box.ledger), before);
      fixture((other) => {
        if (assets) writeFileSync(other.env.assetsPath, assets);
        const oracle = pythonSelect(other, args);
        if (name !== "reviewer override") assert.notEqual(oracle.status, 0, oracle.stdout);
        if (result.kind === "handled") {
          assert.equal(result.exitCode, oracle.status);
          assert.equal(result.stdout, oracle.stdout);
          assert.equal(result.stderr, oracle.stderr);
        }
      });
    }));
}
