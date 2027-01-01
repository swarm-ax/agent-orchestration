import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  closeSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, beforeEach } from "node:test";
import { fileURLToPath } from "node:url";

import { PROCESS_HANG_TIMEOUT_MS } from "../process-timeout.fixture.ts";

export const home = mkdtempSync(join(tmpdir(), "rpc-key-"));
export const cwd = join(home, "huerto-ñ🌳");
export const state = join(home, ".config", "agent-orchestration");
export const root = join(state, ".idempotency");
export const ledger = join(state, "ledger.jsonl");
export const assets = join(state, "assets.yaml");
export const key = "A0._:-".padEnd(128, "z");
const digest = (k: string) => createHash("sha256").update(k, "ascii").digest("hex");
export const lock = (k = key): string => join(root, "lock-" + digest(k).slice(0, 3));
export const receipt = (k = key): string => join(root, digest(k) + ".json");
export const read = (file: string): string => readFileSync(file, "utf8");
export const env = {
  HOME: home,
  PATH: home + ":" + process.env.PATH,
  LANG: "C.UTF-8",
  TMPDIR: home,
};
export const bridge = fileURLToPath(new URL("../../bridge.py", import.meta.url));
const cli = fileURLToPath(new URL("../../src/cli.ts", import.meta.url));
const preload = new URL("./rpc-key-preload.ts", import.meta.url).href;
export const nodeArgs = (hook = false): string[] => [
  ...(hook ? ["--import", preload] : []),
  cli,
  "--rpc-worker",
];
export const pythonArgs = ["-IB", bridge, "--serve"];
export const options = {
  cwd,
  env,
  timeout: PROCESS_HANG_TIMEOUT_MS,
  killSignal: "SIGKILL" as const,
};
export const request = (command: string, argv: string[], k = key, method = "mutate"): Call => ({
  jsonrpc: "2.0",
  id: 1,
  method,
  params: { command, argv: [...argv, "--idempotency-key=" + k] },
});
export const flags = [
  "--event",
  "friction",
  "--ref",
  "item-7",
  "--note",
  "one line",
  "--repo",
  "orchard",
];
export const log = (k = key): Call => request("log", flags, k);
export const frame = (value: unknown, dir = cwd, extra = {}): string =>
  JSON.stringify({ env: { ...env, ...extra }, cwd: dir, umask: 0o077 }) +
  "\t" +
  JSON.stringify(value) +
  "\n";
export const effects = (): number => read(ledger).trimEnd().split("\n").length - initial;
let initial = 0;
after(() => rmSync(home, { recursive: true, force: true }));
beforeEach(() => {
  rmSync(home, { recursive: true, force: true });
  cpSync(new URL("../../src/slice-router/host-shape/home/", import.meta.url), home, {
    recursive: true,
  });
  mkdirSync(cwd);
  writeFileSync(join(home, "gh"), '#!/bin/sh\necho called >> "$HOME/adapter"\nexit 1\n', {
    mode: 0o700,
  });
  initial = read(ledger).trimEnd().split("\n").length;
});
export function limitedWrite(python: boolean, input: string, limit: number): string {
  const setup =
    "import os,resource,sys;" +
    `resource.setrlimit(resource.RLIMIT_FSIZE,(${limit},${limit}));` +
    "os.execvp(sys.argv[1],sys.argv[1:])";
  const worker = python ? ["python3", ...pythonArgs] : [process.execPath, ...nodeArgs()];
  const r = spawnSync("python3", ["-IB", "-c", setup, ...worker], {
    ...options,
    input,
    encoding: "utf8",
  });
  assert.ifError(r.error);
  assert.equal(r.status, 0, r.stderr);
  return r.stdout;
}
export function run(python: boolean, input: string, noFlock = false): string {
  const r = spawnSync(
    python ? "python3" : process.execPath,
    python ? pythonArgs : nodeArgs(noFlock),
    { ...options, input, encoding: "utf8" },
  );
  assert.ifError(r.error);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stderr, "");
  return r.stdout;
}
export function diagnostic(pattern: string): void {
  const r = spawnSync("python3", ["-IB", bridge, "--cli", "log", ...log().params.argv], {
    ...options,
    encoding: "utf8",
  });
  assert.ifError(r.error);
  assert.equal(r.status, 1);
  assert.ok(r.stdout.includes(pattern), r.stdout);
}
export function result(raw: string, status = 0): Result {
  const reply = parse(raw);
  assert.equal(reply.result?.status, status, raw);
  return reply.result;
}
export function hold(file: string): () => void {
  const fd = openSync(file, "a", 0o600);
  const r = spawnSync("/usr/bin/flock", ["-xn", "3"], {
    ...options,
    stdio: ["ignore", "ignore", "pipe", fd],
  });
  if (r.status !== 0) closeSync(fd);
  assert.equal(r.status, 0, String(r.stderr));
  return () => closeSync(fd);
}

type Call = {
  jsonrpc: string;
  id: number;
  method: string;
  params: { command: string; argv: string[] };
};
type Result = { status: number; stdout: string; stderr: string };
type RecordData = {
  result?: Result;
  error?: { code: number };
  fingerprint?: string;
  ledger?: string;
  streams?: string[];
  files?: { path: string; transient: boolean }[];
};
export function parse(raw: string): RecordData {
  return JSON.parse(raw) as RecordData;
}
export function fingerprint(value: unknown): void {
  assert.equal(typeof value, "string");
  assert.equal(String(value).length, 64);
  assert.ok(
    String(value)
      .split("")
      .every((c) => "0123456789abcdef".includes(c)),
  );
}
