import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test, type TestContext } from "node:test";

import { NOW } from "../../host/probe-argv.fixture.ts";
import { node } from "../../slice-router/probe-harness.fixture.ts";

export { NOW };
export const CLAUDE = "version: 1\nproviders:\n  - id: claude\n";
export const RESET = "2026-12-25T17:00:00+00:00";
export const at = (seconds: number): string =>
  new Date(Date.parse(NOW) + seconds * 1000).toISOString().replace(".000Z", "+00:00");
export const epoch = (iso: string): number => Date.parse(iso) / 1000;

type Window = { used_percent: number; window: string; resets_at: string; observed_at: string };

export function usage(
  used_percent: number,
  observed_at = NOW,
  resets_at = RESET,
): Window & { windows: Window[]; spend_observed: boolean } {
  const window = { used_percent, window: "5h", resets_at, observed_at };
  return { ...window, windows: [window], spend_observed: false };
}

export function verified(provider: string, percent: number): string {
  const status = percent >= 85 ? "low" : "ok";
  return `${provider}: ${status} (${percent}% of 5h, resets ${RESET})\naction: probed 1 provider(s) (1 ${status}); run select to apply them\n`;
}

export function account(dir: string): void {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(join(dir, ".credentials.json"), '{"accessToken":"fixture"}', { mode: 0o600 });
}

type CacheEntry = {
  result?: unknown;
  fetched_at?: number;
  backoff_until?: number;
};

export function readCache(path: string): CacheEntry {
  return JSON.parse(fs.readFileSync(path, "utf8")) as CacheEntry;
}

// This executable only reads a local reply. Its trace records the attempt before validating argv.
const CURL = String.raw`#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const reply = JSON.parse(fs.readFileSync(path.join(__dirname, "reply.json"), "utf8"));
const args = process.argv.slice(2);
const headers = fs.readFileSync(0, "utf8").trimEnd().split("\n").sort();
const valid = args.length === 8 && args.slice(0, 6).join(" ") === "-qs -m 15 -H @- -w" &&
  args[7] === "https://api.anthropic.com/api/oauth/usage" &&
  headers.join("|") === "Accept: application/json|Authorization: Bearer fixture|anthropic-beta: oauth-2025-04-20";
fs.appendFileSync(path.join(__dirname, "attempts"), JSON.stringify({
  kind: "claude", cwd: process.cwd(), home: process.env.HOME, valid,
  assetsLock: fs.existsSync(reply.assets + ".lock.sqlite"),
  ledgerLock: fs.existsSync(reply.ledger + ".write.lock.sqlite"),
}) + "\n");
if (!valid) process.exit(98);
if (reply.replacement !== undefined) fs.writeFileSync(reply.assets, reply.replacement);
if (reply.ledgerDirectory) fs.mkdirSync(reply.ledger);
const [before, after] = args[6].split("%{http_code} %{header_json}");
process.stdout.write(reply.body + before + reply.status + " " + JSON.stringify(reply.headers) + after);
`;

type Reply = {
  status?: number;
  percent?: number;
  retryAfter?: string;
  replacement?: string;
  ledgerDirectory?: boolean;
};
type ProbeReply = { exitCode: number | null; stdout: string; stderr: string };
type Attempt = {
  kind: "claude" | "agy";
  cwd: string;
  home: string;
  valid?: boolean;
  assetsLock?: boolean;
  ledgerLock?: boolean;
};

export type ClaudeFixture = {
  home: string;
  cwd: string;
  bin: string;
  env: NodeJS.ProcessEnv & { HOME: string; AO_HOST_ID: string };
  assets: string;
  ledger: string;
  accountDir: string;
  cacheDir: string;
  curl: string;
  trace: string;
  argv: string[];
  reply(options?: Reply): void;
  cacheFile(dir?: string): string;
  seedCache(fetched?: string, reset?: string, backoffUntil?: number, dir?: string): void;
  attempts(): Attempt[];
  probe(args: readonly string[], vars?: NodeJS.ProcessEnv): ProbeReply;
};

export function claudeFixture(t: TestContext, yaml = CLAUDE): ClaudeFixture {
  const root = fs.mkdtempSync(join(tmpdir(), "ao-p16-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const home = join(root, "home");
  const cwd = join(root, "work");
  const bin = join(root, "bin");
  const tmp = join(root, "tmp");
  const config = join(home, ".config");
  const assetsDir = join(config, "agent-orchestration");
  for (const dir of [cwd, bin, tmp, assetsDir]) fs.mkdirSync(dir, { recursive: true });
  const assets = join(assetsDir, "assets.yaml");
  const ledger = join(assetsDir, "ledger.jsonl");
  const accountDir = join(home, ".claude");
  const cacheDir = join(assetsDir, "usage-cache");
  const env = {
    HOME: home,
    TMPDIR: tmp,
    XDG_CONFIG_HOME: config,
    PATH: bin,
    TZ: "UTC",
    LC_ALL: "C",
    AO_ENGINE: "ts",
    AO_ALLOW_PYTHON: "0",
    AO_NO_DAEMON: "1",
    AO_OFFLINE: "1",
    AO_HOST_ID: "p16-fixture",
    AO_LEDGER_CACHE: "0",
  };
  const trace = join(bin, "attempts");
  const curl = join(bin, "curl");
  fs.symlinkSync(process.execPath, join(bin, "node"));
  fs.writeFileSync(curl, CURL, { mode: 0o700 });
  fs.writeFileSync(assets, yaml, { mode: 0o600 });

  function reply({
    status = 200,
    percent = 90,
    retryAfter,
    replacement,
    ledgerDirectory,
  }: Reply = {}) {
    const body = JSON.stringify({ five_hour: { utilization: percent, resets_at: RESET } });
    const headers = retryAfter === undefined ? {} : { "retry-after": [retryAfter] };
    fs.writeFileSync(
      join(bin, "reply.json"),
      JSON.stringify({ assets, ledger, status, body, headers, replacement, ledgerDirectory }),
    );
  }

  function cacheFile(dir = accountDir) {
    const key = createHash("sha256").update(resolve(cwd, dir)).digest("hex").slice(0, 16);
    return join(cacheDir, `claude-${key}.json`);
  }

  function seedCache(fetched = NOW, reset = RESET, backoff_until = 0, dir = accountDir) {
    fs.mkdirSync(cacheDir, { recursive: true });
    fs.writeFileSync(
      cacheFile(dir),
      JSON.stringify({
        result: usage(42, fetched, reset),
        fetched_at: epoch(fetched),
        backoff_until,
      }),
      { mode: 0o600 },
    );
  }

  function attempts(): Attempt[] {
    if (!fs.existsSync(trace)) return [];
    return fs
      .readFileSync(trace, "utf8")
      .trimEnd()
      .split("\n")
      .map((line) => JSON.parse(line) as Attempt);
  }

  const argv = ["--assets", assets, "--now", NOW, "--full"];
  reply();
  return {
    home,
    cwd,
    bin,
    env,
    assets,
    ledger,
    accountDir,
    cacheDir,
    curl,
    trace,
    argv,
    reply,
    cacheFile,
    seedCache,
    attempts,
    probe(args, vars = env) {
      const { status, stdout, stderr } = node(["probe", ...args], cwd, {
        ...vars,
        AO_ALLOW_PYTHON: "0",
      });
      return { exitCode: status, stdout, stderr };
    },
  };
}

export function assertHistory(
  f: ClaudeFixture,
  readings: readonly (readonly [string, number])[],
): void {
  const rows = fs.readFileSync(f.ledger, "utf8").trimEnd().split("\n");
  assert.deepEqual(
    rows.map((line) => {
      const row = JSON.parse(line) as { provider: string; used_percent: number };
      return [row.provider, row.used_percent];
    }),
    readings,
  );
}

if (import.meta.main)
  void test("the fake curl emits a complete usage response and records one request", async (t) => {
    const { probeClaude } = await import("./probe-sampler-claude.ts");
    const f = claudeFixture(t);
    account(f.accountDir);
    const result = probeClaude(
      {},
      { ms: Date.parse(NOW), offsetMinutes: 0 },
      { cacheDir: f.cacheDir, cacheTtl: 300, fresh: false },
      { env: f.env },
    );
    assert.deepEqual(result, { ok: true, result: usage(90) });
    assert.equal(f.attempts().length, 1);
    assert.partialDeepStrictEqual(f.attempts()[0], { kind: "claude", valid: true });
    assert.deepEqual(readCache(f.cacheFile()).result, usage(90));
  });
