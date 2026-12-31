import { spawnSync, type SpawnSyncReturns } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import type { RoutingEnv } from "../../src/commands-routing/entry.ts";
import { pythonRegex } from "../../src/parity/regex.ts";
import { prepareBridgeArgv } from "../../src/slice-router/bridge-discovery.ts";
import { PORTED_COMMANDS } from "../../src/slice-router/router.ts";
import { allowsPrefix, invocation } from "../../src/slice-router/wire-root.ts";
import { testCliEntry } from "../test-cli-entry.ts";

export { prepareBridgeArgv };

export const allowedPrefixedCommands = (): string[] =>
  PORTED_COMMANDS.filter((command) => allowsPrefix(invocation(["--harness=demo", command], {})));

export function state(home: string): Record<string, string> {
  // The row ID and timestamp are generated per write. Explicit receipt fingerprints are compared.
  const rowMetadata = pythonRegex(`"(ts|idempotency_key)"(: ?)"[^"]+"`, "g");
  return Object.fromEntries(
    readdirSync(home, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile() && !entry.parentPath.startsWith(join(home, "home", ".git")))
      .map(({ name, parentPath }) => {
        const path = join(parentPath, name);
        const contents = path.endsWith(".lock.sqlite")
          ? "<SQLite lock>"
          : readFileSync(path, "utf8")
              .replaceAll(home, "<home>")
              .replaceAll(rowMetadata, '"$1"$2"<generated>"');
        return [path.slice(home.length + 1), contents];
      }),
  );
}

export function selectHost(
  b: { work: string; env: RoutingEnv },
  args: string[],
  lead: readonly string[],
  vars = b.env.env,
): RoutingEnv {
  const { env, globalHarness, harnessArgv } = invocation([...lead, "select", ...args], vars);
  return { ...b.env, env, globalHarness, harnessArgv };
}

export function selectCli(
  b: { work: string; env: RoutingEnv },
  args: string[],
  lead: readonly string[],
): SpawnSyncReturns<string> {
  const result = spawnSync(process.execPath, [testCliEntry(), ...lead, "select", ...args], {
    encoding: "utf8",
    cwd: b.work,
    timeout: 30000,
    env: { ...b.env.env, AO_ENGINE: "ts", AO_ALLOW_PYTHON: "0" },
  });
  return result;
}
