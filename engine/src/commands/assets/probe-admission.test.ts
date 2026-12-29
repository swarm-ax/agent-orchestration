import assert from "node:assert/strict";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { beforeEffects } from "../../slice-router/wrote.ts";
import { deferNow } from "../shared/result.ts";
import { runLiveProbeCommand, type LiveProbeOptions } from "./probe-live.ts";
import { runProbeCommand } from "./probe.ts";
import { nodeAssetsFileOps } from "./transaction.ts";

// Local and injected successes save once. Unsupported targets or history defer
// without sampling, locking or writing. Failures after an attempt never defer.
const initial = "providers:\n  - id: antigravity\n";
const good = { ok: true, result: { used_percent: 20, window: "5h" } } as const;
function fixture(t: TestContext, text = initial) {
  const home = fs.mkdtempSync(join(tmpdir(), "admit-live-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const file = join(home, "assets.yaml");
  const ledger = join(home, "history");
  fs.writeFileSync(file, text);
  const args = ["--assets", file, "--ledger", ledger, "--now", "2026-12-25T12:00:00+00:00"];
  const calls: string[] = [];
  const ops = nodeAssetsFileOps();
  const sample = () => {
    calls.push("sample");
    return good;
  };
  const options: LiveProbeOptions = {
    env: { HOME: home, PATH: "", AO_HOST_ID: "fixture" },
    samplers: { antigravity: sample, codex: sample },
    ops: {
      ...ops,
      rename: (a, b) => {
        calls.push("rename");
        ops.rename(a, b);
      },
    },
    onQuotaSamples: () => {
      assert.ok(fs.readFileSync(file, "utf8").includes("used_percent"));
      calls.push("publish");
    },
  };
  return { home, file, ledger, args, calls, options };
}
for (const run of [runLiveProbeCommand, runProbeCommand]) {
  for (const id of ["codex", "antigravity", "manual"]) {
    void test("route control " + run.name + " " + id, (t) => {
      const f = fixture(t, "providers:\n  - id: " + id + "\n");
      const result = run(f.args, f.options);
      assert.equal(result.status, "handled");
      assert.equal(result.exitCode, 0);
      assert.deepEqual(f.calls, id === "manual" ? [] : ["sample", "rename", "publish"]);
      assert.equal(fs.readdirSync(f.home).filter((n) => n.includes("lock")).length, 1);
    });
  }
  for (const [name, extra] of [
    ["unsupported", "  - id: claude\n"],
    ["overlap", "  - id: second\n    probe: {kind: antigravity}\n"],
    ["unsafe writer", ""],
  ] as const) {
    void test("admission " + run.name + " " + name, (t) => {
      const f = fixture(t, initial + extra);
      if (!extra) fs.writeFileSync(f.ledger + ".order", "split");
      const before = fs.readdirSync(f.home);
      assert.equal(run(f.args, f.options).status, "defer");
      assert.deepEqual(f.calls, []);
      assert.deepEqual(fs.readdirSync(f.home), before);
      assert.equal(fs.readFileSync(f.file, "utf8"), initial + extra);
    });
  }
}
void test("direct entry cannot construct a live sampler", (t) => {
  const f = fixture(t);
  assert.equal(runLiveProbeCommand(f.args, { env: f.options.env ?? {} }).status, "defer");
  assert.deepEqual(fs.readdirSync(f.home), ["assets.yaml"]);
});
void test("a late defer is terminal even without a visible write", (t) => {
  const f = fixture(t);
  const r = runLiveProbeCommand(f.args, {
    ...f.options,
    samplers: {
      antigravity: () => {
        f.calls.push("attempt");
        return deferNow("sensitive");
      },
    },
  });
  assert.deepEqual(f.calls, ["attempt"]);
  assert.equal(r.status, "handled");
  assert.equal(r.exitCode, 1);
  assert.ok(!r.stdout.includes("sensitive"));
});
void test("a retained history path detects retargeting during the sample", (t) => {
  const f = fixture(t);
  for (const dir of ["old", "new"]) fs.mkdirSync(join(f.home, dir));
  const link = join(f.home, "current");
  fs.symlinkSync("old", link);
  f.args[3] = join(link, "history");
  const r = runLiveProbeCommand(f.args, {
    env: f.options.env ?? {},
    samplers: {
      antigravity: () => {
        fs.unlinkSync(link);
        fs.symlinkSync("new", link);
        return good;
      },
    },
  });
  assert.equal(r.status, "handled");
  assert.equal(r.exitCode, 1);
  assert.ok(r.stdout.includes("assets saved but quota history changed"));
  for (const dir of ["old", "new"]) assert.deepEqual(fs.readdirSync(join(f.home, dir)), []);
});

void test("two distinct accounts share a batch across a transaction retry", (t) => {
  const text = initial + "  - id: other\n    probe: {kind: antigravity, home: ~/other}\n";
  const f = fixture(t, text);
  const r = runLiveProbeCommand(f.args, {
    ...f.options,
    hooks: {
      afterStage: ({ attempt }) => {
        f.calls.push("stage");
        if (attempt === 1) fs.writeFileSync(f.file, text + "# independent edit\n");
      },
    },
    onQuotaSamples: (_ledger, rows) => {
      assert.deepEqual(
        rows.map((row) => row.provider),
        ["antigravity", "other"],
      );
      assert.ok(fs.readFileSync(f.file, "utf8").includes("independent edit"));
      f.calls.push("publish");
    },
  });
  assert.equal(r.status, "handled");
  assert.equal(r.exitCode, 0);
  assert.deepEqual(f.calls, ["sample", "sample", "stage", "stage", "rename", "publish"]);
});

void test("unexpected lock-phase errors stay native before any visible write", (t) => {
  const f = fixture(t);
  const result = runLiveProbeCommand(f.args, {
    ...f.options,
    hooks: {
      beforeStage: () => {
        throw new Error("private");
      },
    },
  });
  assert.equal(result.status, "handled");
  assert.equal(result.exitCode, 1);
  assert.ok(!result.stdout.includes("private"));
  assert.deepEqual(f.calls, ["sample"]);
  assert.equal(fs.readFileSync(f.file, "utf8"), initial);
});

void test("two home spellings for the same account defer before the first call", (t) => {
  const f = fixture(t, initial + "  - id: other\n    probe: {kind: antigravity, home: ~/alias}\n");
  fs.symlinkSync(".", join(f.home, "alias"));
  assert.equal(runLiveProbeCommand(f.args, f.options).status, "defer");
  assert.deepEqual(f.calls, []);
});

void test("mixed results validate prior readings at publication without replay", (t) => {
  const f = fixture(t, initial + "  - id: codex\n");
  const prior =
    JSON.stringify({
      ts: f.args[5],
      event: "quota-sample",
      provider: "codex",
      window: "5h",
      used_percent: 20,
      resets_at: "9999-12-31T23:59:59-05:00",
    }) + "\n";
  fs.writeFileSync(f.ledger, prior);
  const { onQuotaSamples, ...options } = f.options;
  assert.ok(onQuotaSamples);
  const result = runLiveProbeCommand(f.args, options);
  assert.equal(result.status, "handled");
  assert.equal(result.exitCode, 1);
  assert.ok(result.stdout.includes("assets saved but quota history changed"));
  assert.deepEqual(f.calls, ["sample", "sample", "rename"]);
  assert.equal(fs.readFileSync(f.ledger, "utf8"), prior);
});

for (const harness of [undefined, "t3"]) {
  void test(
    "mixed --available defers before Codex with " + (harness ?? "default") + " harness",
    (t) => {
      const text = "providers:\n  - id: codex\n  - id: antigravity\n";
      const f = fixture(t, text);
      const env = {
        ...f.options.env,
        AGENT_ORCHESTRATION_ASSETS: f.file,
        AGENT_ORCHESTRATION_HARNESS: harness,
      };
      const codex = t.mock.fn(() => good);
      const args = ["--available=codex:m,antigravity:m", "--now=2026-12-25T12:00:00+00:00"];
      const result = beforeEffects(() =>
        runProbeCommand(args, { ...f.options, env, samplers: { codex } }),
      );
      assert.deepEqual(result, { status: "defer", reason: "sampler 'antigravity'" });
      assert.equal(codex.mock.callCount(), 0);
      assert.deepEqual(f.calls, []);
      assert.deepEqual(fs.readdirSync(f.home), ["assets.yaml"]);
      assert.equal(fs.readFileSync(f.file, "utf8"), text);
    },
  );
}

void test("local save failure gives local recovery without private details", (t) => {
  const f = fixture(t, "providers:\n  - id: codex\n");
  const r = runLiveProbeCommand(f.args, {
    ...f.options,
    hooks: {
      beforeStage: () => {
        throw Object.assign(new Error("private"), { code: "ENOSPC" });
      },
    },
  });
  assert.equal(r.status, "handled");
  assert.equal(r.exitCode, 1);
  assert.ok(!r.stdout.includes("private") && !r.stdout.includes("accounts"));
  assert.deepEqual(f.calls, ["sample"]);
});
