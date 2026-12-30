import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { deferNow, finish, handled } from "../shared/result.ts";
import { runLiveProbeCommand } from "./entry-probe-live.ts";

void test("quota history preserves a finished result and distinguishes deferrals and ordinary failures", (t) => {
  const home = mkdtempSync(join(tmpdir(), "probe-refusal-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const file = join(home, "assets.yaml");
  const initial = "version: 1\nproviders:\n  - id: codex\n    status: ok\n";
  const decided = handled(1, [], "error: unsafe history\naction: inspect history\n");
  const cases = [
    { sink: () => finish(decided), expected: decided },
    { sink: () => deferNow("history changed"), expected: undefined },
    {
      sink: () => {
        throw new Error("unavailable");
      },
      expected: undefined,
    },
  ];
  for (const [index, item] of cases.entries()) {
    writeFileSync(file, initial, { mode: 0o600 });
    const result = runLiveProbeCommand(["--assets", file, "--now", "2026-12-25T12:00:00+00:00"], {
      env: { PATH: "/usr/bin:/bin", HOME: home },
      home,
      hasAgy: () => false,
      samplers: { codex: () => ({ ok: true, result: { used_percent: 25, window: "5h" } }) },
      onQuotaSamples: item.sink,
    });
    if (index === 0) assert.deepEqual(result, item.expected);
    else {
      assert.equal(result.status, "handled");
      if (index === 1) {
        assert.equal(result.exitCode, 1);
        assert.ok(result.stdout.includes("assets saved but quota history changed"));
      } else {
        assert.equal(result.exitCode, 0);
        assert.ok(result.stdout.includes("advisory: quota history could not be saved"));
      }
    }
  }
});
