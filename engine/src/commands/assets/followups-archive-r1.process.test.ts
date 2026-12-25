// Review regression for PR #1987: a deeply nested expired follow-up still archives natively.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { runFollowups } from "./entry.ts";

const ORCH_PY = new URL("../../../../skills/agent-orchestration/scripts/orch.py", import.meta.url)
  .pathname;
const NOW = "2026-12-25T10:20:30+00:00";
const ASSETS = [
  "version: 1",
  "updated: 2026-12-01T00:00:00+00:00",
  "providers:",
  "  - id: codex",
  "    status: ok",
  "followups:",
  "  - kind: ui-review",
  "    ref: task-old",
  "    needs: ui-ux-review",
  "    recorded_at: 2026-12-01T00:00:00+00:00",
  `    meta: ${"[".repeat(205)}1${"]".repeat(205)}`,
  "",
].join("\n");

function seed(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), "k4-followups-r1-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, "assets.yaml"), ASSETS, { mode: 0o600 });
  return dir;
}
const expire = (dir: string) => [
  "followups",
  "--expire",
  "--assets",
  join(dir, "assets.yaml"),
  "--ledger",
  join(dir, "ledger.jsonl"),
  "--now",
  NOW,
];

await test("followups --expire archives a follow-up nested 205 levels like Python", (t) => {
  const pyHome = seed(t);
  const enHome = seed(t);
  const py = spawnSync("python3", [ORCH_PY, ...expire(pyHome)], {
    encoding: "utf8",
    env: {
      PATH: process.env.PATH,
      HOME: pyHome,
      TMPDIR: pyHome,
      AGENT_ORCHESTRATION_ENGINE: "python",
      NO_COLOR: "1",
    },
  });
  const en = runFollowups(expire(enHome), { home: enHome, env: { HOME: enHome } });
  assert.equal(py.status, 0, py.stdout + py.stderr);
  assert.equal(en.status, "handled", JSON.stringify(en));
  assert.equal(en.exitCode, 0, en.stdout);
  assert.equal(en.stdout, py.stdout);
  for (const name of ["assets.yaml", "followups-archive.jsonl"])
    assert.equal(
      readFileSync(join(enHome, name), "utf8"),
      readFileSync(join(pyHome, name), "utf8"),
    );
});
