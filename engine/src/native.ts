import process from "node:process";

import { runDiscoverCli } from "./commands/ops/discover.ts";
import { main } from "./main.ts";
import { runNativePorted } from "./slice-router/wire-native.ts";
import { runReviewPackCli } from "./tools-cli-pack.ts";

const args = process.argv.slice(3);
if (process.argv[2] === "discover") process.exitCode = runDiscoverCli(args);
else if (process.argv[2] === "review-pack") process.exitCode = runReviewPackCli(args);
else process.exitCode = await main(runNativePorted, true);
