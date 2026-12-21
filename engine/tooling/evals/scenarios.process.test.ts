import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { loadScenarios } from "./scenarios.ts";

const repository = fileURLToPath(new URL("../../..", import.meta.url));
const orch = `${repository}/skills/agent-orchestration/scripts/orch.py`;
const external = new Set(["gh"]);

await test("every command and flag a scenario expects exists in the real CLI help", () => {
  const help = new Map<string, string>();
  for (const item of loadScenarios()) {
    for (const matcher of [...item.ran, ...(item.any ?? []), ...(item.never ?? [])]) {
      if (external.has(matcher.command)) continue;
      if (!help.has(matcher.command)) {
        const run = spawnSync("python3", ["-I", orch, matcher.command, "--help"], {
          encoding: "utf8",
          cwd: repository,
        });
        assert.ok(
          !matcher.command.startsWith("-"),
          `${item.id}: ${matcher.command} is not a command`,
        );
        assert.equal(run.status, 0, `${item.id}: ${matcher.command} is not an orch command`);
        help.set(matcher.command, run.stdout);
      }
      for (const flag of matcher.flags ?? []) {
        const name = flag.split("=")[0] ?? flag;
        const text = help.get(matcher.command) ?? "";
        const starts = [" ", "[", "|", "(", ","];
        const ends = [" ", "=", ",", "\n", "[", "]", "|", ")"];
        assert.ok(
          starts.some((start) => ends.some((end) => text.includes(`${start}${name}${end}`))),
          `${item.id}: ${matcher.command} has no ${name}`,
        );
      }
    }
  }
});
