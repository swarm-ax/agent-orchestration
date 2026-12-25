import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { loadScenarios } from "./scenarios.ts";

const repository = fileURLToPath(new URL("../../..", import.meta.url));
const orch = `${repository}/skills/agent-orchestration/scripts/orch.py`;
const external = new Set(["gh"]);

// Option lines of argparse help start with the option names, `-h, --help` or `--ref REF, --alias`;
// a name that only appears inside another option's description does not count.
function optionNames(text: string): Set<string> {
  const names = new Set<string>();
  // The usage block lists options that the option table does not (`[--event select|...]`): it
  // runs from `usage:` to the first blank line or option line, so descriptions never count.
  const lines = text.split("\n");
  const from = lines.findIndex((line) => line.startsWith("usage:"));
  const rest = from < 0 ? [] : lines.slice(from);
  const stop = rest.findIndex(
    (line, index) => index > 0 && (line.trim() === "" || line.trimStart().startsWith("-")),
  );
  const usage = (stop < 0 ? rest : rest.slice(0, stop)).join(" ");
  for (const word of usage.split(/[\s[\]|(){},]+/u))
    if (word.startsWith("--")) names.add(word.split("=")[0] ?? word);
  for (const line of lines) {
    const trimmed = line.trimStart();
    if (!trimmed.startsWith("-")) continue;
    for (const piece of (trimmed.split("  ")[0] ?? "").split(", "))
      names.add(piece.split(" ")[0]?.split("=")[0] ?? "");
  }
  return names;
}

await test("every command and flag a scenario expects exists in the real CLI help", () => {
  const help = new Map<string, string>();
  for (const item of loadScenarios()) {
    for (const matcher of [...item.ran, ...(item.any ?? []), ...(item.never ?? [])]) {
      if (external.has(matcher.command)) continue;
      if (!help.has(matcher.command)) {
        const run = spawnSync("python3", ["-I", orch, matcher.command, "--help"], {
          encoding: "utf8",
          cwd: repository,
          env: { ...process.env, AO_OFFLINE: "1" },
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
        const names = optionNames(help.get(matcher.command) ?? "");
        assert.ok(names.has(name), `${item.id}: ${matcher.command} has no ${name}`);
      }
    }
  }
});
