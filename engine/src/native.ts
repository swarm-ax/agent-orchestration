import process from "node:process";

import { main } from "./main.ts";
import { runNativePorted } from "./slice-router/wire-native.ts";

process.exitCode = await main(runNativePorted, true);
