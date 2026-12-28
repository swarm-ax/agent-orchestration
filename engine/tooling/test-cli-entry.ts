import { existsSync } from "node:fs";
import { resolve } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

export const UNBUNDLED_CLI_ENTRY = fileURLToPath(new URL("../src/cli.ts", import.meta.url));

export function testCliEntry(env: NodeJS.ProcessEnv = process.env): string {
  const override = env.AO_TEST_CLI_ENTRY;
  if (override === undefined || override === "") return UNBUNDLED_CLI_ENTRY;
  const resolved = resolve(override);
  if (!existsSync(resolved)) {
    throw new Error(`AO_TEST_CLI_ENTRY does not exist: ${resolved}`);
  }
  return resolved;
}
