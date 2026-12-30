import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { finishLaunchLocks } from "../../src/commands-dispatch/launch-gate.ts";
import { renderSelectLedgerLine } from "../../src/commands-dispatch/launch-payload.ts";
import { commitReceipt } from "../../src/commands-ledger/handback-intake-io.ts";
import { formatReportRow } from "../../src/commands-ledger/report-row.ts";
import { formatQualityLines } from "../../src/commands/board/tick-quality-label.ts";
import { runLogMutation } from "../../src/commands/ledger/log.ts";
import { logRetroStart } from "../../src/commands/retro/start.ts";
import { reviewLine } from "../../src/commands/review/review-append.ts";

export const now = "2026-01-01T00:00:00+00:00";
export const version = "1.2.3";
export const stamp = ["--now", now];
const select = [
  "--event",
  "select",
  "--repo",
  "demo",
  "--surface",
  "subagent",
  "--complexity",
  "trivial",
  "--risk",
  "low",
  "--provider",
  "openai",
  "--model",
  "gpt",
  "--effort",
  "low",
  "--role",
  "reviewer",
  ...stamp,
];

export type Box = {
  home: string;
  hostPath: string;
  assets: string;
  env: NodeJS.ProcessEnv;
  ledger: string;
};

export const ledgerWriters = {
  log: (box: Box): string => {
    const result = runLogMutation(select, {
      cwd: box.home,
      assetsPath: box.assets,
      env: box.env,
      skillVersion: version,
    });
    assert.equal(result.status, "handled", JSON.stringify(result));
    return readFileSync(box.ledger, "utf8");
  },
  retro: (box: Box): string => {
    const env = { cwd: box.home, assetsPath: box.assets, env: box.env, skillVersion: version };
    const argv = ["--event", "retro", "--repo", "demo", ...stamp];
    const opened = logRetroStart([...argv, "--phase", "start"], env);
    assert.equal(opened.status, "handled", JSON.stringify(opened));
    const claim = /--claim (\w+)/.exec(JSON.stringify(opened))?.[1] ?? "";
    const closed = logRetroStart([...argv, "--claim", claim], env);
    assert.equal(closed.status, "handled", JSON.stringify(closed));
    return readFileSync(box.ledger, "utf8");
  },
  report: (_box: Box, host: string): string =>
    formatReportRow({
      repo: "demo",
      event: "pr-1",
      kind: "review",
      silent: false,
      host,
      skillVersion: version,
    }),
  launch: (_box: Box, host: string): string =>
    renderSelectLedgerLine({ event: "select", host_id: host }),
  launchGate: (box: Box): string => {
    const spec = join(box.home, "sample.launch.yaml");
    writeFileSync(spec, "");
    writeFileSync(`${box.ledger}.gates.json`, '{"sample":{"ref":"pr-1","inputs":null}}');
    const env = { cwd: box.home, assetsPath: box.assets, env: box.env };
    assert.equal(
      finishLaunchLocks(spec, env, () => 0, box.ledger, now, "sample"),
      undefined,
    );
    return readFileSync(box.ledger, "utf8");
  },
  handback: (box: Box): string => {
    const pointer = { path: "receipt.json", mode: "private", sha256: "0".repeat(64) };
    commitReceipt(
      { ledger: box.ledger, real: box.ledger, rotateAt: 0, check: () => undefined },
      box.env,
      () => ({ result: { check: "local", pointer }, pointer, summary: "" }),
      now,
      "demo",
      "pr-1",
      { version, key: "k" },
    );
    return readFileSync(box.ledger, "utf8");
  },
  tick: (_box: Box, host: string): string =>
    formatQualityLines([{ event: "stalled-tick" }], host, version).join(""),
  review: (_box: Box, host: string): string =>
    reviewLine({ event: "review" }, { host, version, key: "k" }),
};
