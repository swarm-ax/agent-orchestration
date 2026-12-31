import { existsSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

import { skillFile } from "./skill-dir.ts";

const thisFile = fileURLToPath(import.meta.url);
const checkoutCli = resolve(join(dirname(thisFile), "cli.ts"));

/** The downloaded engine ships no `bridge.py`, so it cannot hand an RPC request to Python. */
export const BRIDGE_UNAVAILABLE =
  "This request needs Python, which the installed engine cannot run over RPC; action: run it as a command with scripts/orch <command>";

export const present = (path: string): boolean => existsSync(path);

/** True when `engineRoot` is a source checkout containing `src/cli.ts`. */
export function isCheckoutRoot(engineRoot: string): boolean {
  return existsSync(join(engineRoot, "src", "cli.ts"));
}

/** Absolute `AO_ENGINE_DIR` when it points to a source checkout containing `src/cli.ts`. */
export function envCheckoutRoot(
  env: Readonly<Record<string, string | undefined>> = process.env,
): string | undefined {
  const dir = env.AO_ENGINE_DIR ?? "";
  if (dir === "" || !isAbsolute(dir)) return undefined;
  const resolved = resolve(dir);
  return isCheckoutRoot(resolved) ? resolved : undefined;
}

/**
 * Script path to respawn this engine: the current `.mjs` bundle when bundled (or when
 * `src/cli.ts` is absent), otherwise `<engine>/src/cli.ts` in a source checkout.
 */
export function selfEntry(): string {
  return thisFile.endsWith(".mjs") || !existsSync(checkoutCli) ? thisFile : checkoutCli;
}

/** Checkout root for source runs (or bundles launched with `AO_ENGINE_DIR`), else the skill folder. */
export function ownerRoot(
  env: Readonly<Record<string, string | undefined>> = process.env,
  isBundle = selfEntry().endsWith(".mjs"),
): string {
  const envCheckout = isBundle ? envCheckoutRoot(env) : undefined;
  if (envCheckout !== undefined) return resolve(dirname(realpathSync(envCheckout)));
  const engineRoot = resolve(dirname(thisFile), "..");
  return !isBundle && isCheckoutRoot(engineRoot)
    ? resolve(dirname(engineRoot))
    : dirname(skillFile("SKILL.md", env));
}
