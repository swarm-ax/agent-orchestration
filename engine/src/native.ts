import process from "node:process";

import { runDiscoverCli } from "./commands/ops/discover.ts";
import { main } from "./main.ts";
import { runNativePorted } from "./slice-router/wire-native.ts";

process.exitCode =
  process.argv[2] === "discover"
    ? runDiscoverCli(process.argv.slice(3))
    : await main(runNativePorted, true);
