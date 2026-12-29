import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { scratchRoot } from "../scratch-root.ts";

const runner = join(import.meta.dirname, "../run-tests.ts");

const cases = [
  ["unset count", undefined, undefined, undefined, "2"],
  ["existing unrelated option", "1", "core.pager", "", "3"],
  ["existing correct option", "1", "Maintenance.Auto", "false", "2"],
  ["existing conflicting option", "1", "gc.auto", "6700", "3"],
] as const;

for (const [name, count, key, value, expectedCount] of cases) {
  await test(`runner disables Git auto maintenance with ${name}`, (t) => {
    const cwd = mkdtempSync(join(scratchRoot(), "ao-runner-git-"));
    t.after(() => rmSync(cwd, { recursive: true, force: true }));
    writeFileSync(join(cwd, "package.json"), '{"type":"module"}');
    writeFileSync(
      join(cwd, "git-config.test.ts"),
      `
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { test } from "node:test";

test("child Git config", () => {
  assert.equal(process.env.GIT_CONFIG_COUNT, ${JSON.stringify(expectedCount)});
  assert.equal(process.env.GIT_CONFIG_KEY_0, ${JSON.stringify(key ?? "maintenance.auto")});
  assert.equal(process.env.GIT_CONFIG_VALUE_0, ${JSON.stringify(value ?? "false")});
  assert.equal(process.env.GIT_CONFIG_NOSYSTEM, "1");
  assert.equal(process.env.GIT_CONFIG_GLOBAL, "/dev/null");
  assert.equal(process.env.GIT_CONFIG_SYSTEM, "/dev/null");
  const get = (key) => execFileSync("git", ["config", "--get", key], { encoding: "utf8" }).trim();
  assert.equal(get("maintenance.auto"), "false");
  assert.equal(get("gc.auto"), "0");
});
`,
    );
    const result = spawnSync(process.execPath, [runner, "--group", "unit"], {
      cwd,
      encoding: "utf8",
      env: {
        PATH: process.env.PATH,
        AO_VERIFY_SLOT: "0",
        AO_ENGINE_TEST_CONCURRENCY: "1",
        GIT_CONFIG_COUNT: count,
        GIT_CONFIG_KEY_0: key,
        GIT_CONFIG_VALUE_0: value,
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_CONFIG_SYSTEM: "/dev/null",
      },
    });
    assert.equal(result.status, 0, result.stderr + result.stdout);
  });
}
