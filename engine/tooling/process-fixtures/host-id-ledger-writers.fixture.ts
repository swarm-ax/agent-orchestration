import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { finishLaunchLocks } from "../../src/commands-dispatch/launch-gate.ts";
import { renderSelectLedgerLine } from "../../src/commands-dispatch/launch-payload.ts";
import { commitReceipt, pairedCompletion } from "../../src/commands-ledger/handback-intake-io.ts";
import { formatReportRow } from "../../src/commands-ledger/report-row.ts";
import { formatQualityLines } from "../../src/commands/board/tick-quality-label.ts";
import { runLogMutation } from "../../src/commands/ledger/log.ts";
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
  report: (_box: Box, host: string): string =>
    formatReportRow({
      repo: "demo",
      event: "pr-1",
      kind: "review",
      silent: false,
      host,
      skillVersion: version,
      ts: now,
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
    const target = { ledger: box.ledger, real: box.ledger, rotateAt: 0, check: () => undefined };
    const result = { check: "local", pointer, summary: "" };
    commitReceipt(
      target,
      box.env,
      { preview: () => result, save: () => result },
      {
        ts: now,
        repo: "demo",
        ref: "pr-1",
        run: null,
        identity: {
          version: 1,
          kind: "local",
          namespace: "demo",
          local_id: "pr-1",
          external: "unverified",
        },
        seal: { version, key: "k" },
      },
      pairedCompletion(target),
    );
    return readFileSync(box.ledger, "utf8");
  },
  tick: (_box: Box, host: string): string =>
    formatQualityLines([{ event: "stalled-tick" }], host, version).join(""),
  review: (_box: Box, host: string): string =>
    reviewLine({ event: "review" }, { host, version, key: "k" }),
};
