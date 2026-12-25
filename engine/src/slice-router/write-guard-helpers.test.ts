import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import test from "node:test";

import { writeAtomic } from "../commands/board/snapshot.ts";
import { nodeStateFiles } from "../commands/landing/forge/state-files.ts";
import { appendLine } from "../commands/ledger/store.ts";
import { withTurn } from "../commands/ops/turn-files.ts";
import { appendUsage } from "../commands/ops/usage-store.ts";
import { readStable, replaceChecked } from "../plan-catalog/files.ts";
import { runPorted, type Dispatch } from "./wire.ts";

const enc = new TextEncoder();
const tsAssets = () => enc.encode("preferences:\n  runtime:\n    engine: ts\n");

async function runGuarded(
  argv: readonly string[],
  dispatch: Dispatch,
): Promise<[number | undefined, string]> {
  let stderr = "";
  const code = await runPorted(argv, {
    native: false,
    node: true,
    env: { HOME: "/nonexistent", PATH: "" },
    cwd: "/work",
    read: tsAssets,
    load: () => Promise.resolve(dispatch),
    stdout: () => {},
    stderr: (text) => {
      stderr += text;
    },
  });
  return [code, stderr];
}

await test("every shared write helper trips the write guard (plan, ledger, snapshot, usage, turn, state-files)", async () => {
  const dir = realpathSync(mkdtempSync("/tmp/ao-helpers-"));
  try {
    // 1. plan-catalog/files.ts replaceChecked
    const plan = `${dir}/plan.md`;
    writeFileSync(plan, "before\n");
    const [planCode, planErr] = await runGuarded(["item", plan, "a"], () => {
      const base = readStable(plan, readFileSync);
      replaceChecked(plan, base, Buffer.from("after\n"), readFileSync);
      return { status: "defer", reason: "handler failed: late" };
    });
    assert.equal(planCode, 1);
    assert.equal(planErr.includes(`cat ${plan}`), true, planErr);

    // 2. commands/ledger/store.ts appendLine (covers log, retro, select, dispatch-check)
    const ledger = `${dir}/ledger.jsonl`;
    writeFileSync(ledger, "");
    for (const cmd of ["log", "select", "dispatch-check"]) {
      const [code, err] = await runGuarded([cmd], () => {
        appendLine(ledger, '{"event":"test"}\n', false);
        return { status: "defer", reason: "handler failed: late" };
      });
      assert.equal(code, 1);
      assert.equal(err.includes(`tail -n 5 ${ledger}`), true, err);
    }

    // 3. commands/board/snapshot.ts writeAtomic (covers snapshot --out and tick)
    const snap = `${dir}/snap.json`;
    const [snapCode, snapErr] = await runGuarded(["snapshot", "--out", snap], () => {
      assert.equal(writeAtomic(snap, "{}\n"), true);
      return { status: "defer", reason: "handler failed: late" };
    });
    assert.equal(snapCode, 1);
    assert.equal(snapErr.includes(`cat ${snap}`), true, snapErr);

    // 4. commands/ops/usage-store.ts appendUsage
    const usageLedger = `${dir}/usage.jsonl`;
    writeFileSync(usageLedger, "");
    const [usageCode, usageErr] = await runGuarded(["usage", "--from", "manual"], () => {
      appendUsage(
        usageLedger,
        { AO_HOST_ID: "h" },
        "k1",
        (h) => `{"event":"usage","run_key":"k1","host_id":"${h}"}\n`,
      );
      return { status: "defer", reason: "handler failed: late" };
    });
    assert.equal(usageCode, 1);
    assert.equal(usageErr.includes(`tail -n 5 ${usageLedger}`), true, usageErr);

    // 5. commands/ops/turn-files.ts withTurn (replace + audit + unlink)
    const turnDir = `${dir}/turns`;
    const state = `${turnDir}/abc.json`;
    const [turnCode, turnErr] = await runGuarded(
      ["operator-turn", "acquire", "--resource", "res1", "--state-dir", turnDir],
      () => {
        withTurn(
          state,
          "res1",
          () => {
            throw new Error("busy");
          },
          (turn) => turn.commit({ replace: '{"a":1}\n', rows: ['{"e":"acquire"}'] }),
        );
        return { status: "defer", reason: "handler failed: late" };
      },
    );
    assert.equal(turnCode, 1);
    assert.equal(
      turnErr.includes(`orch.py operator-turn status --resource res1 --state-dir ${turnDir}`),
      true,
      turnErr,
    );

    // 6. commands/landing/forge/state-files.ts atomicText and unlink (used by gate-state)
    const gateDir = `${dir}/gates`;
    mkdirSync(gateDir);
    const gate = `${gateDir}/ledger.jsonl.gates.json`;
    const files = nodeStateFiles(dir);
    const [gateWriteCode, gateWriteErr] = await runGuarded(["dispatch-check"], () => {
      files.atomicText(gate, "{}\n");
      return { status: "defer", reason: "handler failed: late" };
    });
    assert.equal(gateWriteCode, 1);
    assert.equal(gateWriteErr.includes(`tail -n 5 ${gate}`), true, gateWriteErr);

    const [gateUnlinkCode, gateUnlinkErr] = await runGuarded(["dispatch-check"], () => {
      files.unlink(gate);
      return { status: "defer", reason: "handler failed: late" };
    });
    assert.equal(gateUnlinkCode, 1);
    assert.equal(gateUnlinkErr.includes(gate), true, gateUnlinkErr);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
