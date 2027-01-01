import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, beforeEach } from "node:test";

import { nativeWorker } from "../../tooling/tests/native-keyed-worker.ts";
import { makeRepoFixture } from "../commands/landing/node-compositor-fixture.test.ts";
import { workerProcess } from "../daemon-worker.ts";

export const fx = makeRepoFixture("## Orchestration\n- Repo-name: demo\n");
process.env.NODE_OPTIONS = nativeWorker;

const priorDirectory = process.cwd();
process.chdir(fx.repo);
after(() => {
  process.chdir(priorDirectory);
  rmSync(fx.dir, { recursive: true, force: true });
});
export const state = join(fx.dir, "state");
export const ledger = join(state, "ledger.jsonl");
export const store = join(state, ".idempotency");
const stub = join(fx.dir, "stub");
mkdirSync(stub);
for (const tool of ["python3", "gh"])
  writeFileSync(join(stub, tool), "#!/bin/sh\nexit 97\n", { mode: 0o755 });
export const assets = `preferences:
  review: {cross_family_high_risk: false}
providers:
  - {id: codex, plan: Fixture, policy: spend-first, status: ok}
`;
beforeEach(() => {
  rmSync(state, { recursive: true, force: true });
  mkdirSync(state);
  writeFileSync(fx.assets, assets);
  writeFileSync(ledger, "");
});
export const env = {
  ...fx.env,
  NODE_OPTIONS: nativeWorker,
  TZ: process.env.TZ,
  LANG: "C.UTF-8",
  AGENT_ORCHESTRATION_ASSETS: fx.assets,
  PATH: stub + ":" + fx.env.PATH,
};
export const context = { cwd: fx.repo, env, umask: 63 };
export const cli = join(import.meta.dirname, "../cli.ts");
export const bridge = join(import.meta.dirname, "../../bridge.py");
export const gates = {
  select: [
    "--available",
    "codex:gpt-6-2-sol",
    "--role",
    "implementer",
    "--complexity",
    "standard",
    "--risk",
    "low",
    "--ref",
    "beds",
    "--run-id",
    "auto",
  ],
  "dispatch-check": ["--ref", "beds", "--expected", "codex:gpt-6-2-sol@low,default"],
  "review-round": ["--self", "--ref", "beds", "--run-id", "round-a"],
  "land-check": [
    "--ref",
    "github.com/org/demo#15",
    "--risk",
    "low",
    "--repo-dir",
    fx.repo,
    "--base",
    fx.base,
    "--head",
    fx.head,
  ],
};
export const request = (command: string, argv: string[], key = "sample"): Request => ({
  jsonrpc: "2.0",
  id: 1,
  method: "mutate",
  params: { command, argv: [...argv, "--idempotency-key", key] },
});
export type Request = {
  jsonrpc: string;
  id: number;
  method: string;
  params: { command: string; argv: string[] };
};
export function child(req: Request, python: boolean): unknown {
  const done = spawnSync(
    python ? "python3" : process.execPath,
    python ? ["-IB", bridge] : [cli, "--rpc-worker"],
    {
      input: (python ? "" : "null\t") + JSON.stringify(req) + "\n",
      encoding: "utf8",
      timeout: 30000,
      env: python ? { ...env, PATH: fx.env.PATH, AO_ENGINE: "python" } : env,
    },
  );
  assert.equal(done.status, 0, done.stderr);
  return JSON.parse(done.stdout) as unknown;
}
export async function rpc(req: Request, extra = {}, cwd = fx.repo): Promise<unknown> {
  const worker = await workerProcess(() => {}, { delay: 0, durable: false }, "ts");
  try {
    const caller = { ...context, cwd, env: { ...env, ...extra } };
    const reply = await worker.dispatch(JSON.stringify(caller) + "\t" + JSON.stringify(req), false);
    return reply === undefined ? undefined : (JSON.parse(reply) as unknown);
  } finally {
    worker.close();
  }
}
export function dispatchArgs(): string[] {
  const pick = spawnSync("python3", ["-IB", bridge, "--cli", "select", ...gates.select], {
    env: { ...env, PATH: fx.env.PATH, AO_ENGINE: "python" },
    encoding: "utf8",
    timeout: 30000,
  });
  assert.equal(pick.status, 0, pick.stdout + pick.stderr);
  const selection = pick.stdout.split("--selection ")[1]?.split(" ")[0] ?? "";
  const rows = read(ledger)
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as Record<string, unknown>);
  const row = rows.find((item) => item.event === "select-receipt");
  const [provider = "", model = "", effort = ""] = String(row?.rung).replace("@", ":").split(":");
  return [
    "--ref",
    "beds",
    "--selection",
    selection,
    "--provider",
    provider,
    "--model",
    model,
    "--effort",
    effort,
    "--service-tier",
    String(row?.service_tier),
    "--worker-run",
    "worker-1",
  ];
}
export const read = (path: string): string => readFileSync(path, "utf8");
// The persistent worker and its caller need not share either a directory or a time zone.
export function framed(
  req: Request,
  workerTZ: string,
  TZ: string,
  python = false,
  extra = {},
  cwd = fx.repo,
): unknown {
  const dir = join(state, "worker");
  mkdirSync(dir, { recursive: true });
  const files = readdirSync(dir);
  const caller = {
    ...context,
    cwd,
    env: { ...env, TZ, ...extra, ...(python ? { PATH: fx.env.PATH, AO_ENGINE: "python" } : {}) },
  };
  const result = spawnSync(
    python ? "python3" : process.execPath,
    python ? ["-IB", bridge, "--serve"] : [cli, "--rpc-worker"],
    {
      cwd: dir,
      env: { ...env, TZ: workerTZ, PATH: fx.env.PATH },
      timeout: 30000,
      encoding: "utf8",
      input: JSON.stringify(caller) + "\t" + JSON.stringify(req) + "\n",
    },
  );
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(readdirSync(dir), files);
  return JSON.parse(result.stdout) as unknown;
}
