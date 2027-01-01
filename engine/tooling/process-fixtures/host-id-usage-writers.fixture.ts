import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { appendQuotaSamples } from "../../src/commands/assets/probe-sample-sink.ts";
import { importAntigravity } from "../../src/commands/ops/usage-antigravity.ts";
import { runUsage } from "../../src/commands/ops/usage.ts";
import { resetWrite } from "../../src/slice-router/wrote.ts";
import { PROCESS_HANG_TIMEOUT_MS } from "../process-timeout.fixture.ts";
import { now, stamp, version, type Box } from "./host-id-ledger-writers.fixture.ts";

export const usageWriters = {
  quotaSample: (box: Box): string => {
    const sample = { provider: "fixture", window: null, used_percent: 2, resets_at: null };
    appendQuotaSamples(box.ledger, [sample], now, 0, box.env);
    return readFileSync(box.ledger, "utf8");
  },
  manual: (box: Box): string =>
    usage(box, ["--from", "manual", "--run-id", "manual-1", "--role", "reviewer"]),
  capture: (box: Box): string => {
    const sessions = join(box.home, "sessions");
    mkdirSync(sessions);
    writeFileSync(
      join(sessions, "session.jsonl"),
      JSON.stringify({
        type: "assistant",
        sessionId: "session-1",
        requestId: "request-1",
        timestamp: now,
        message: { id: "message-1", model: "claude-opus-5-5", usage: { input_tokens: 1 } },
      }) + "\n",
    );
    return usage(box, ["--from", "claude", "--sessions", sessions]);
  },
  antigravity: (box: Box): string => {
    const sessions = join(box.home, "sessions");
    const logs = join(sessions, "p/antigravity-acp/brain/s/.system_generated/logs");
    mkdirSync(logs, { recursive: true });
    writeFileSync(
      join(logs, "transcript.jsonl"),
      '{"type":"PLANNER_RESPONSE","input_tokens":1,"cache_read_tokens":0,"output_tokens":1}\n',
    );
    const result = importAntigravity(
      sessions,
      join(box.home, "cursors"),
      box.ledger,
      { cwd: box.home, env: box.env },
      now,
      version,
      100,
    );
    assert.equal(result.kind, "handled");
    return readFileSync(box.ledger, "utf8");
  },
};

function usage(box: Box, flags: string[]): string {
  const result = runUsage([...flags, ...stamp, "--assets", box.assets], {
    cwd: box.home,
    env: box.env,
  });
  assert.equal(result.status, "handled");
  return readFileSync(box.ledger, "utf8");
}

const scripts = join(import.meta.dirname, "../../../skills/agent-orchestration/scripts");
const oracle = [
  "import json, sys",
  "sys.path.insert(0, sys.argv[1])",
  "import orch_ledger, orch_store",
  "store = orch_store.JsonlStore(orch_ledger, sys.argv[2], orch_ledger._Settings)",
  "for line in sys.stdin:",
  "    row = json.loads(line)",
  "    row['host_id'] = store._read_host_id()",
  '    sys.stdout.write(json.dumps(row, separators=(",", ":")) + "\\n")',
].join("\n");

export function withHome(forced: string | undefined, work: (box: Box) => void): void {
  const home = mkdtempSync(join(tmpdir(), "host-parity-"));
  try {
    const hostPath = join(home, ".local/state/agent-orchestration/host-id");
    mkdirSync(dirname(hostPath), { recursive: true });
    const assets = join(home, "assets.yaml");
    writeFileSync(assets, "preferences:\n  ledger:\n    usage_enabled: true\n");
    const env = {
      HOME: home,
      PATH: process.env.PATH,
      AO_HOST_ID: forced,
      AGENT_ORCHESTRATION_ASSETS: assets,
    };
    resetWrite();
    work({ home, hostPath, assets, env, ledger: join(home, "ledger.jsonl") });
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

export function compare(lines: string, box: Box): void {
  assert.ok(lines.length > 0);
  const expected = execFileSync("python3", ["-B", "-c", oracle, scripts, box.ledger], {
    env: box.env,
    input: lines,
    timeout: PROCESS_HANG_TIMEOUT_MS,
  });
  assert.equal(lines, expected.toString("utf8"));
}
