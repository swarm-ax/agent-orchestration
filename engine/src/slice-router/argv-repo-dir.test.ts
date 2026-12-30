import assert from "node:assert/strict";
import test from "node:test";

import inventory from "./argv-inventory.json" with { type: "json" };

// Replaces test_all_checkout_commands_accept_repo_dir; retired commands are left out.
const CHECKOUT = `backlog board decide dispatch-check failure handback item land-check ledger-check log
  plan policy prod-check report retro-check review-round scope select snapshot tick usage worktrees`;
const RETIRED = new Set(["correct-identity", "rebalance", "schedule-codex"]);

await test("every active checkout subcommand accepts --repo-dir", () => {
  const accepting = Object.entries(inventory)
    .filter(([name, { flags }]) => !RETIRED.has(name) && flags.split(" ").includes("repo-dir"))
    .map(([name]) => name);
  assert.deepEqual(
    accepting.sort(),
    CHECKOUT.replaceAll("\n", " ").split(" ").filter(Boolean).sort(),
  );
});
