import process from "node:process";

import { runDiscoverCli } from "./commands/ops/discover.ts";
import { main } from "./main.ts";
import { runNativePorted } from "./slice-router/wire-native.ts";

process.exitCode =
  process.argv[2] === "discover" && process.env._AO_CAPTURE !== "1"
    ? runDiscoverCli(process.argv.slice(3))
    : await main(runNativePorted, true);
