import process from "node:process";

import { runDiscoverCli } from "./commands/ops/discover.ts";
import { runWorktrees } from "./commands/worktrees/entry.ts";
import { runOwnership } from "./commands/worktrees/ownership.ts";
import { main } from "./main.ts";
import { runQueueWatch } from "./queue-watch/cli.ts";
import { exitQueueWatchService } from "./queue-watch/service-entry.ts";
import { runNativePorted } from "./slice-router/wire-native.ts";
import { runReviewPackCli } from "./tools-cli-pack.ts";

const command = process.argv[2] ?? "";
const args = process.argv.slice(3);
if (command === "daemon" || command === "mcp" || command === "pipe" || command === "--rpc-worker") {
  console.error(
    `error: ${command} requires Node 26+ (not available in the native binary yet)\naction: run scripts/orch ${command} with Node 26+ on PATH or set AO_NODE=/path/to/node`,
  );
  process.exitCode = 1;
} else if (process.argv[2] === "discover") process.exitCode = runDiscoverCli(args);
else if (command === "review-pack") process.exitCode = runReviewPackCli(args);
else if (command === "queue-watch" && args[0] === "serve")
  await exitQueueWatchService(args.slice(1), process.env);
else if (command === "queue-watch") process.exitCode = runQueueWatch(args, process.env);
else if (command === "worktrees" && args[0] === "ownership")
  process.exitCode = await runOwnership(args.slice(1));
else if (command === "worktrees") process.exitCode = await runWorktrees(args);
else process.exitCode = await main(runNativePorted, true);
