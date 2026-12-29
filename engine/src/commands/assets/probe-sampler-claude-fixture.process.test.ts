import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test, { type TestContext } from "node:test";

import { PyInt } from "../landing/forge/py-json.ts";

const SCRIPTS = resolve(import.meta.dirname, "../../../../skills/agent-orchestration/scripts");
export const ISO = "2026-12-25T00:15:00+02:00";
export const NOW = { ms: Date.parse(ISO), offsetMinutes: 120 };
export const FUTURE = "2026-12-25T01:00:00Z";
const DRIVER = String.raw`
import json, sys, os
import urllib.request
from urllib.error import HTTPError

sys.path.insert(0, sys.argv[1])
import orch_core as core
import orch_probe
import orch_quota_probes as probes

cmd, iso, data = json.load(sys.stdin)
now = core.datetime.fromisoformat(iso)
if cmd == "ledger":
    for path, result, delay, interval in data:
        rows = list(orch_probe._quota_samples(core, "demo", result))
        core._ledger.append_quota_samples(core, path, rows, now + core.timedelta(seconds=delay), interval)
    output = None
else:
    cfg, status, body, retry = data
    class Response:
        def __enter__(self): return self
        def __exit__(self, *args): pass
        def read(self): return (body if cmd == "wire" else json.dumps(body)).encode()
    calls = []
    real = urllib.request.urlopen
    def request(req, timeout):
        calls.append(1)
        event = cfg.get("event")
        if event:
            path = os.path.join(cfg["_cache_dir"], os.listdir(cfg["_cache_dir"])[0])
            if event == "remove": os.unlink(path)
            if event == "replace":
                os.unlink(path)
                open(path,"w").write("{}")
            if event == "change": open(path,"w").write("{}")
            if event == "interrupt":
                os.unlink(path)
                os.mkdir(path)

        assert req.full_url == probes.ANTHROPIC_USAGE_URL and timeout == 15
        assert req.get_header("Authorization") == "Bearer fixture"
        assert req.get_header("Anthropic-beta") == "oauth-2025-04-20"
        assert req.get_header("Accept") == "application/json"
        if cfg.get("loopback"):
            wire = urllib.request.Request(cfg["loopback"], headers=dict(req.header_items()))
            return real(wire, timeout=cfg["timeout"])
        if status == 0:
            raise OSError("mock transport failure")
        if status >= 300:
            raise HTTPError(req.full_url, status, "", {"Retry-After": retry}, None)
        return Response()
    urllib.request.urlopen = request
    result, error = probes.probe_claude(core, cfg, now)
    assert len(calls) == cfg.get("calls", len(calls)) <= 1
    output = {"ok": False, "error": error} if error else {"ok": True, "result": result}
# JSON.parse rounds an int that no double holds, so it travels as its digits.
def spelled(value):
    if isinstance(value, dict): return {k: spelled(v) for k, v in value.items()}
    if isinstance(value, list): return [spelled(v) for v in value]
    return {"int": str(value)} if isinstance(value, int) and float(value) != value else value
sys.setrecursionlimit(1000000)
print(json.dumps(spelled(output)))
`;

/** The JSON text of an outcome, with each int no double holds as the oracle spells it. */
export function spelled(value: unknown): string {
  if (value instanceof PyInt) {
    const near = Number(value.value);
    return BigInt(near) === value.value ? String(near) : `{"int":"${value.toString()}"}`;
  }
  if (Array.isArray(value)) return `[${value.map(spelled).join(",")}]`;
  if (typeof value !== "object" || value === null) return JSON.stringify(value);
  const fields = Object.entries(value).map(
    ([key, item]) => `${JSON.stringify(key)}:${spelled(item)}`,
  );
  return `{${fields.join(",")}}`;
}

export function sandbox(t: TestContext): {
  HOME: string;
  CLAUDE_CONFIG_DIR: string;
  AO_HOST_ID: string;
} {
  const HOME = mkdtempSync(join(tmpdir(), "ao-claude-"));
  t.after(() => rmSync(HOME, { recursive: true, force: true }));
  return { HOME, CLAUDE_CONFIG_DIR: join(HOME, "account"), AO_HOST_ID: "fixture-host" };
}

export function oracle(
  env: ReturnType<typeof sandbox>,
  cmd: string,
  data: unknown,
  iso = ISO,
): string {
  const run = spawnSync("/usr/bin/env", ["python3", "-c", DRIVER, SCRIPTS], {
    env: { ...env, PATH: process.env.PATH, PYTHONDONTWRITEBYTECODE: "1" },
    input: JSON.stringify([cmd, iso, data]),
    encoding: "utf8",
  });
  assert.equal(run.status, 0, run.stderr);
  return JSON.stringify(JSON.parse(run.stdout));
}

export function credentials(dir: string, contents: unknown): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, ".credentials.json"), JSON.stringify(contents));
}

// Shell lines for a stand-in curl: answer as curl does, expanding its own -w argument.
export function stubReply(body: string, code: string, headers: string): string {
  return `printf '%s%s%s %s%s' '${body}' "\${7%%%\\{http_code\\}*}" '${code}' '${headers}' "\${7##*%\\{header_json\\}}"
`;
}

// Imported by the other differential cases. Run this contract only as a test entry.
if (import.meta.main)
  void test("Claude keeps the reading when a regular file blocks the cache directory", async (t) => {
    const { probeClaude } = await import("./probe-sampler-claude.ts");
    const env = sandbox(t);
    credentials(env.CLAUDE_CONFIG_DIR, { accessToken: "fixture" });
    const cacheDir = join(env.HOME, "blocked");
    writeFileSync(cacheDir, "unchanged");
    const body = { seven_day: { utilization: 65 } };
    const expected = oracle(env, "claude", [{ _cache_dir: cacheDir, calls: 1 }, 200, body, null]);
    assert.equal(readFileSync(cacheDir, "utf8"), "unchanged");
    let calls = 0;
    const got = probeClaude(
      {},
      NOW,
      { cacheDir, fresh: false, cacheTtl: 300 },
      {
        env,
        request: () => {
          calls++;
          return { status: 200, body };
        },
      },
    );
    assert.equal(calls, 1);
    assert.equal(JSON.stringify(got), expected);
    assert.equal(readFileSync(cacheDir, "utf8"), "unchanged");
  });
