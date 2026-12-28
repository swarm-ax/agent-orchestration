import { existsSync } from "node:fs";
import { resolve } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

export const UNBUNDLED_CLI_ENTRY = fileURLToPath(new URL("../src/cli.ts", import.meta.url));

function requireExisting(value: string, label: string): string {
  const resolved = resolve(value);
  if (!existsSync(resolved)) {
    throw new Error(`${label} does not exist: ${resolved}`);
  }
  return resolved;
}

export function testCliEntry(env: NodeJS.ProcessEnv = process.env): string {
  if (env.AO_TEST_CLI_ENTRY !== undefined) {
    if (env.AO_TEST_CLI_ENTRY === "") return UNBUNDLED_CLI_ENTRY;
    return requireExisting(env.AO_TEST_CLI_ENTRY, "AO_TEST_CLI_ENTRY");
  }
  const fallback = env.TEST_CLI_ENTRY;
  if (fallback === undefined || fallback === "") return UNBUNDLED_CLI_ENTRY;
  return requireExisting(fallback, "TEST_CLI_ENTRY");
}
