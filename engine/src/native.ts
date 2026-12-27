import process from "node:process";

import { runDiscoverCli } from "./commands/ops/discover.ts";
import { main } from "./main.ts";
import { runNativePorted } from "./slice-router/wire-native.ts";
import { runReviewPackCli } from "./tools-cli-pack.ts";

const [command, ...args] = process.argv.slice(2);
if (command === "discover") process.exitCode = runDiscoverCli(args);
else if (command === "review-pack") process.exitCode = runReviewPackCli(args);
else process.exitCode = await main(runNativePorted, true);
