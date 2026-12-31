import assert from "node:assert/strict";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { runLiveProbeCommand } from "./probe-live.ts";
import { nodeAssetsFileOps } from "./transaction.ts";

// A concurrent writer owns its preference edit. This probe keeps the thresholds,
// cache TTL, durability and interval it admitted. Never resample during the save.
const low = "low_threshold: 10";
const ttl = "usage_cache_ttl_seconds: 10";
const interval = "ledger: {quota_sample_min_minutes: 30}";
for (const [provider, edit] of [
  ["codex", low],
  ["codex", "exhausted_threshold: 15"],
  ["codex", ttl],
  ["codex", "daemon: {durability: on}"],
  ["codex", interval],
  ["codex", "ledger: {layout: single}"],
  ["manual", low],
  ["manual", ttl],
  ["antigravity", low],
  ["antigravity", interval],
  ["failed", low],
  ["codex", "# comment"],
  ["codex", "  - id: spare"],
  ["codex", "unrelated: true"],
] as const) {
  void test("merge concurrent " + edit + " for " + provider, (t) => {
    const home = fs.mkdtempSync(join(tmpdir(), "probe-prefs-"));
    t.after(() => fs.rmSync(home, { recursive: true, force: true }));
    const file = join(home, "assets.yaml");
    const pid = provider === "failed" ? "antigravity" : provider;
    const initial = "providers:\n  - id: " + pid + "\n";
    const extra =
      edit.startsWith("#") || edit.startsWith(" ") ? edit : "preferences: {" + edit + "}";
    fs.writeFileSync(file, initial);
    const ops = nodeAssetsFileOps();
    let reads = 0;
    const samples: number[] = [];
    const staged: boolean[] = [];
    const history: number[] = [];
    const result = runLiveProbeCommand(["--assets", file, "--now", "2026-12-25T12:00:00+00:00"], {
      env: { HOME: home, PATH: "", AO_HOST_ID: "fixture" },
      samplers: {
        [pid]: (_cfg, _now, ctx) => {
          samples.push(ctx.cacheTtl);
          return provider === "failed"
            ? { ok: false, error: "unverified (fixture)" }
            : { ok: true, result: { used_percent: 20, window: "5h" } };
        },
      },
      ops: {
        ...ops,
        readFile(path) {
          if (path === file && ++reads === 2) fs.writeFileSync(path, initial + extra + "\n");
          return ops.readFile(path);
        },
        writeStaged(dir, bytes, durable) {
          staged.push(durable);
          return ops.writeStaged(dir, bytes, durable);
        },
      },
      onQuotaSamples: (_path, rows, _iso, min) => {
        for (const row of rows) history.push(row.used_percent, min);
      },
    });
    assert.equal(result.status, "handled");
    assert.equal(result.exitCode, 0, result.stdout);
    assert.deepEqual(samples, provider === "manual" ? [] : [300]);
    const success = provider !== "manual" && provider !== "failed";
    assert.deepEqual(history, success ? [20, 15] : []);
    assert.deepEqual(staged, success ? [false] : []);
    const saved = fs.readFileSync(file, "utf8");
    assert.ok(saved.includes(edit));
    assert.equal(saved.includes("used_percent: 20"), success);
  });
}
