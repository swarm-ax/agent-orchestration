import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";

import { PROCESS_HANG_TIMEOUT_MS } from "../../tooling/process-timeout.fixture.ts";
import {
  cachePathForArchive,
  ledgerCacheDir,
  loadArchiveSummaries,
  persistArchiveSummaries,
  type LedgerSummarySpec,
} from "./ledger-cache.ts";

const SETTLED = { nowNs: () => BigInt(Date.now()) * 1_000_000n + 10_000_000_000n };
const SPEC: LedgerSummarySpec = {
  strict: true,
  keptEvents: ["select", "review-round", "complete", "capacity"],
  unrankedEvents: ["filing", "report"],
};

const WORKER = `
import { loadArchiveSummaries, persistArchiveSummaries } from ${JSON.stringify(resolve(import.meta.dirname, "ledger-cache.ts"))};
const [archive, home, cache, ready, go, tag] = process.argv.slice(1);
const env = { HOME: home, XDG_CACHE_HOME: cache };
const spec = { strict: true, keptEvents: ["select", "review-round", "complete", "capacity"], unrankedEvents: ["filing", "report"] };
const settled = { nowNs: () => BigInt(Date.now()) * 1_000_000n + 10_000_000_000n };
const loaded = loadArchiveSummaries([archive], spec, env, settled);
import { writeFileSync, existsSync } from "node:fs";
writeFileSync(ready, tag);
while (!existsSync(go)) {}
const wrote = persistArchiveSummaries(loaded.pending, env, settled);
console.log(JSON.stringify({ tag, wrote, rows: loaded.rows.length, lines: loaded.line_count }));
`;

function waitForFile(path: string, timeoutMs: number): Promise<void> {
  return new Promise((resolveDone, reject) => {
    const start = Date.now();
    const tick = (): void => {
      if (existsSync(path)) {
        resolveDone();
        return;
      }
      if (Date.now() - start > timeoutMs) {
        reject(new Error(`timed out waiting for ${path}`));
        return;
      }
      setTimeout(tick, 10);
    };
    tick();
  });
}

void test("two concurrent writers produce one valid mode 0600 cache file with no temp leftovers", async () => {
  const root = mkdtempSync(join(tmpdir(), "ao-ledger-cache-conc-"));
  const home = join(root, "home");
  const cache = join(root, "cache");
  const archive = join(root, "ledger.jsonl.archive-0000000000000001");
  const go = join(root, "go");
  mkdirSync(home, { recursive: true });
  try {
    const lines = [
      '{"event":"usage","k":"1"}',
      '{"event":"select","provider":"p1","model":"m1"}',
      '{"event":"filing","ref":"r1"}',
      ...Array.from({ length: 500 }, (_, i) => `{"event":"usage","i":${i}}`),
      '{"event":"complete","outcome":"done"}',
    ];
    writeFileSync(archive, lines.join("\n") + "\n");
    const spawnWorker = (tag: string) => {
      const ready = join(root, `ready-${tag}`);
      const child = spawn(
        process.execPath,
        ["--input-type=module", "-e", WORKER, archive, home, cache, ready, go, tag],
        { env: { HOME: home, XDG_CACHE_HOME: cache, PATH: process.env.PATH ?? "" } },
      );
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (chunk: Buffer) => {
        stdout += chunk.toString("utf8");
      });
      child.stderr.on("data", (chunk: Buffer) => {
        stderr += chunk.toString("utf8");
      });
      const done = new Promise<{ code: number | null; stdout: string; stderr: string }>(
        (resolveDone, reject) => {
          child.on("error", reject);
          child.on("close", (code) => resolveDone({ code, stdout, stderr }));
        },
      );
      return { ready, done };
    };
    const w1 = spawnWorker("a");
    const w2 = spawnWorker("b");
    await Promise.all([waitForFile(w1.ready, 10_000), waitForFile(w2.ready, 10_000)]);
    writeFileSync(go, "1");
    const [r1, r2] = await Promise.all([w1.done, w2.done]);
    assert.equal(r1.code, 0, r1.stderr);
    assert.equal(r2.code, 0, r2.stderr);
    const p1 = JSON.parse(r1.stdout.trim()) as { wrote: number };
    const p2 = JSON.parse(r2.stdout.trim()) as { wrote: number };
    assert.equal(p1.wrote, 1);
    assert.equal(p2.wrote, 1);
    const env = { HOME: home, XDG_CACHE_HOME: cache };
    const dir = ledgerCacheDir(env);
    assert.ok(dir !== undefined);
    const entries = readdirSync(dir);
    assert.equal(
      entries.some((name) => name.endsWith(".tmp")),
      false,
    );
    const cacheFile = cachePathForArchive(archive, env);
    assert.ok(cacheFile !== undefined && existsSync(cacheFile));
    assert.equal(statSync(cacheFile).mode & 0o777, 0o600);
    const warm = loadArchiveSummaries([archive], SPEC, env, SETTLED);
    assert.equal(warm.hits, 1);
    assert.equal(warm.misses, 0);
    assert.equal(warm.rows.length, 2);
    assert.equal(warm.unranked.length, 1);
    assert.equal(warm.line_count, lines.length);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

void test("differential comparison against Python orch_selection_history", () => {
  const root = mkdtempSync(join(tmpdir(), "ao-ledger-cache-py-"));
  const home = join(root, "home");
  const cache = join(root, "cache");
  const ledgerDir = join(root, "ledger");
  mkdirSync(home, { recursive: true });
  mkdirSync(ledgerDir, { recursive: true });
  try {
    const scriptsDir = resolve(import.meta.dirname, "../../../skills/agent-orchestration/scripts");
    const a1 = join(ledgerDir, "ledger.jsonl.archive-0000000000000001");
    const a2 = join(ledgerDir, "ledger.jsonl.archive-0000000000000002");
    const rows1 = [
      '{"event":"usage","run_key":"u1","tokens":10}',
      '{"event":"select","provider":"p1","model":"m1","role":"reviewer","base":"b1"}',
      '{"event":"complete","outcome":"ok","provider":"p1","model":"m1"}',
      "",
    ];
    const rows2 = [
      '{"event":"usage","run_key":"u2","tokens":20}',
      '{"event":"review-round","ref":"r1","result":"clean"}',
      '{"event":"sel\\u0065ct","provider":"p2","model":"m2","role":"reviewer","base":"b2"}',
    ];
    writeFileSync(a1, rows1.join("\n") + "\n");
    writeFileSync(a2, rows2.join("\n") + "\n");
    writeFileSync(join(ledgerDir, "ledger.jsonl"), "");

    const pyScript = `
import json, sys
sys.path.insert(0, sys.argv[1])
import orch
import orch_selection_history as sh
ledger = sys.argv[2]
archives = sorted([sys.argv[3], sys.argv[4]])
results = []
for arc in archives:
    s = sh._LedgerSummary(None, False, False)
    with open(arc, "rb") as stream:
        sh._summarize(orch, stream, s)
        anchor = sh._anchor(stream, stream.tell())
    results.append({
        "line_count": s.line_count,
        "strict_invalid": bool(s.strict_invalid),
        "anchor": anchor,
        "events": [r.get("event") for r in s.rows],
    })
print(json.dumps(results))
`;
    const py = spawnSync(
      "python3",
      ["-I", "-c", pyScript, scriptsDir, join(ledgerDir, "ledger.jsonl"), a1, a2],
      {
        env: {
          HOME: home,
          XDG_CACHE_HOME: cache,
          AO_ENGINE: "python",
          PATH: process.env.PATH ?? "",
        },
        encoding: "utf8",
      },
    );
    assert.equal(py.status, 0, py.stderr);
    const pyRes = JSON.parse(py.stdout.trim()) as {
      line_count: number;
      strict_invalid: boolean;
      anchor: string;
      events: string[];
    }[];
    const env = { HOME: home, XDG_CACHE_HOME: cache };
    const tsCold = loadArchiveSummaries([a1, a2], SPEC, env, SETTLED);
    assert.equal(persistArchiveSummaries(tsCold.pending, env, SETTLED), 2);
    const tsWarm = loadArchiveSummaries([a1, a2], SPEC, env, SETTLED);
    assert.equal(tsWarm.hits, 2);
    assert.equal(tsWarm.line_count, (pyRes[0]?.line_count ?? 0) + (pyRes[1]?.line_count ?? 0));
    assert.equal(
      tsWarm.strict_invalid,
      (pyRes[0]?.strict_invalid ?? false) || (pyRes[1]?.strict_invalid ?? false),
    );
    assert.equal(tsCold.pending[0]?.summary.key.anchorHash, pyRes[0]?.anchor);
    assert.equal(tsCold.pending[1]?.summary.key.anchorHash, pyRes[1]?.anchor);
    assert.deepEqual(
      tsWarm.rows.map((r) => r.event),
      [...(pyRes[0]?.events ?? []), ...(pyRes[1]?.events ?? [])],
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

void test("F3: FIFO archive is refused without blocking", () => {
  const root = mkdtempSync(join(tmpdir(), "ao-ledger-cache-fifo-"));
  const home = join(root, "home");
  const cache = join(root, "cache");
  const fifo = join(root, "ledger.jsonl.archive-0000000000000001");
  mkdirSync(home, { recursive: true });
  try {
    const mk = spawnSync("mkfifo", [fifo], { encoding: "utf8" });
    assert.equal(mk.status, 0, mk.stderr);
    const code = `
import { loadArchiveSummary } from ${JSON.stringify(resolve(import.meta.dirname, "ledger-cache.ts"))};
try {
  loadArchiveSummary(process.argv[1], { strict: true, keptEvents: ["select"], unrankedEvents: [] }, { HOME: process.argv[2], XDG_CACHE_HOME: process.argv[3] });
  process.exit(1);
} catch {
  process.exit(0);
}`;
    const res = spawnSync(
      process.execPath,
      ["--input-type=module", "-e", code, fifo, home, cache],
      {
        env: { HOME: home, XDG_CACHE_HOME: cache, PATH: process.env.PATH ?? "" },
        encoding: "utf8",
        timeout: PROCESS_HANG_TIMEOUT_MS,
      },
    );
    assert.equal(res.status, 0, res.stderr);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
