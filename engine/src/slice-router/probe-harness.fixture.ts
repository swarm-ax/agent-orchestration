import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { PROCESS_HANG_TIMEOUT_MS } from "../../tooling/process-timeout.fixture.ts";
import { record } from "../contracts.ts";
import { envFor, NOW } from "../host/probe-argv.fixture.ts";

const cli = fileURLToPath(new URL("../cli.ts", import.meta.url));
export const orch = fileURLToPath(
  new URL("../../../skills/agent-orchestration/scripts/orch.py", import.meta.url),
);
export const bridge = fileURLToPath(new URL("../../bridge.py", import.meta.url));
export const assets = `version: 1
providers:
  - id: codex
    aliases: {codex: [route]}
    status: exhausted
    exhausted_until: 2026-12-24T12:00:00+00:00
  - id: manual
    aliases: {t3: [route]}
    status: ok
`;
export const live = ["--available=route:m", "--provider=route", "--now=" + NOW];
export const common = ["--provider=route", "--now=" + NOW];
export const env = (cwd: string): NodeJS.ProcessEnv => ({
  ...envFor(cwd),
  AGENT_ORCHESTRATION_ASSETS: join(cwd, "assets.yaml"),
  AGENT_ORCHESTRATION_HARNESS: "t3",
  AO_OFFLINE: "1",
  AO_NO_DAEMON: "1",
  PYTHONDONTWRITEBYTECODE: "1",
});

export const raceHook = `--import=data:text/javascript,${encodeURIComponent(`
  import { registerHooks } from "node:module";
  registerHooks({ load(url, context, next) {
    if (!url.endsWith("/commands/assets/probe-sampler-codex.ts")) return next(url, context);
    return { format: "module", shortCircuit: true, source: ${JSON.stringify(`
      import { appendFileSync } from "node:fs";
      import { probeCodex as local } from "./probe-sampler-codex.ts?real";
      export function probeCodex(...args) {
        appendFileSync("sampler-calls", "sample\\n");
        if (process.env.PROBE_RACE !== "1") return local(...args);
        appendFileSync("assets.yaml", "harnesses: false\\n");
        return { ok: false, error: "fixture" };
      }
    `)} };
  } });`)}`;

type ProbeResult = { status: number | null; stdout: string; stderr: string };

export function run(
  bin: string,
  argv: readonly string[],
  cwd: string,
  vars = env(cwd),
  input?: string,
): ProbeResult {
  const result = spawnSync(bin, argv, {
    cwd,
    env: vars,
    input,
    encoding: "utf8",
    timeout: PROCESS_HANG_TIMEOUT_MS,
  });
  assert.ifError(result.error);
  assert.equal(result.signal, null);
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

export const node = (
  argv: readonly string[],
  cwd: string,
  vars = env(cwd),
  input?: string,
): ProbeResult => run(process.execPath, [cli, ...argv], cwd, vars, input);

export function json(text: string): Record<string, unknown> {
  const parsed: unknown = JSON.parse(text);
  assert.ok(record(parsed), text);
  return parsed;
}
