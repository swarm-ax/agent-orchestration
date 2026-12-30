import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import process from "node:process";

import { writeAtomic } from "../src/commands/board/snapshot.ts";
import { nodeStateFiles } from "../src/commands/landing/forge/state-files.ts";
import { appendLine, ROTATE_BYTES } from "../src/commands/ledger/store.ts";
import { withTurn } from "../src/commands/ops/turn-files.ts";
import { appendUsage } from "../src/commands/ops/usage-store.ts";
import { readStable, replaceChecked } from "../src/plan-catalog/files.ts";
import { runPorted, type Dispatch } from "../src/slice-router/wire.ts";

const enc = new TextEncoder();
const tsAssets = () => enc.encode("preferences:\n  runtime:\n    engine: ts\n");
const dir = mkdtempSync(join(process.argv[2] ?? "/tmp", "ao-wguard-native-"));

async function runCase(
  argv: readonly string[],
  dispatch: Dispatch,
): Promise<[number | undefined, string]> {
  let err = "";
  const code = await runPorted(argv, {
    native: true,
    node: false,
    env: { HOME: dir, AO_ENGINE: "ts" },
    cwd: dir,
    read: tsAssets,
    load: () => Promise.resolve(dispatch),
    stdout: () => {},
    stderr: (text) => {
      err += text;
    },
  });
  return [code, err];
}

const readBytes = (path: string): Buffer => readFileSync(path);

try {
  const [preCode, preErr] = await runCase(["item", "p.md", "a"], () => ({
    status: "defer",
    reason: "repeated flag",
  }));

  const plan = join(dir, "p.md");
  writeFileSync(plan, "before\n");
  const [planCode, planErr] = await runCase(["item", plan, "a"], () => {
    const base = readStable(plan, readBytes);
    replaceChecked(plan, base, Buffer.from("after\n"), readBytes);
    return { status: "defer", reason: "handler failed: post-write" };
  });

  const [resetCode, resetErr] = await runCase(["log"], () => ({
    status: "defer",
    reason: "repeated flag",
  }));

  const ledger = join(dir, "ledger.jsonl");
  writeFileSync(ledger, "");
  const [ledgerCode, ledgerErr] = await runCase(["log"], () => {
    appendLine(ledger, '{"event":"select"}\n', false, undefined, undefined, ROTATE_BYTES);
    return { status: "defer", reason: "handler failed: post-write" };
  });

  const snap = join(dir, "s.json");
  const [snapCode, snapErr] = await runCase(["tick"], () => {
    writeAtomic(snap, "{}\n");
    return { status: "defer", reason: "handler failed: post-write" };
  });

  const usageLedger = join(dir, "usage.jsonl");
  writeFileSync(usageLedger, "");
  const [usageCode, usageErr] = await runCase(["usage"], () => {
    appendUsage(
      usageLedger,
      { AO_HOST_ID: "h" },
      "k1",
      (h) => `{"event":"usage","run_key":"k1","host_id":"${h}"}\n`,
    );
    return { status: "defer", reason: "handler failed: post-write" };
  });

  const state = join(dir, "turns", "r.json");
  const [turnCode, turnErr] = await runCase(["operator-turn", "acquire", "--resource", "r"], () => {
    withTurn(
      state,
      "r",
      () => {
        throw new Error("busy");
      },
      (turn) => turn.commit({ replace: '{"a":1}\n', rows: ['{"e":"acquire"}'] }),
    );
    return { status: "defer", reason: "handler failed: post-write" };
  });

  const gateFile = join(dir, "ledger.jsonl.gates.json");
  const files = nodeStateFiles(dir);
  const [gateWriteCode, gateWriteErr] = await runCase(["dispatch-check"], () => {
    files.atomicText(gateFile, "{}\n");
    return { status: "defer", reason: "handler failed: post-write" };
  });
  const [gateUnlinkCode, gateUnlinkErr] = await runCase(["dispatch-check"], () => {
    files.unlink(gateFile);
    return { status: "defer", reason: "handler failed: post-write" };
  });

  const ok =
    preCode === undefined &&
    preErr === "" &&
    planCode === 1 &&
    planErr.includes(`cat ${plan}`) &&
    resetCode === undefined &&
    resetErr === "" &&
    ledgerCode === 1 &&
    ledgerErr.includes(`tail -n 5 ${ledger}`) &&
    snapCode === 1 &&
    snapErr.includes(`cat ${snap}`) &&
    usageCode === 1 &&
    usageErr.includes(`tail -n 5 ${usageLedger}`) &&
    turnCode === 1 &&
    turnErr.includes("orch.py operator-turn status --resource r") &&
    gateWriteCode === 1 &&
    gateWriteErr.includes(gateFile) &&
    gateUnlinkCode === 1 &&
    gateUnlinkErr.includes(gateFile);

  process.stdout.write(`${ok}\n`);
  if (!ok) {
    process.stderr.write(
      JSON.stringify({
        preCode,
        planCode,
        planErr,
        resetCode,
        ledgerCode,
        ledgerErr,
        snapCode,
        usageCode,
        turnCode,
        turnErr,
      }) + "\n",
    );
    process.exitCode = 1;
  }
} finally {
  rmSync(dir, { recursive: true, force: true });
}
