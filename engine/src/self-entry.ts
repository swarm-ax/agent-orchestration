import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { skillFile } from "./skill-dir.ts";

const thisFile = fileURLToPath(import.meta.url);
const checkoutCli = resolve(join(dirname(thisFile), "cli.ts"));

/** True when `engineRoot` is a source checkout containing `src/cli.ts`. */
export function isCheckoutRoot(engineRoot: string): boolean {
  return existsSync(join(engineRoot, "src", "cli.ts"));
}

/**
 * Script path to respawn this engine: the current `.mjs` bundle when bundled (or when
 * `src/cli.ts` is absent), otherwise `<engine>/src/cli.ts` in a source checkout.
 */
export function selfEntry(): string {
  return thisFile.endsWith(".mjs") || !existsSync(checkoutCli) ? thisFile : checkoutCli;
}

/** Checkout root for source runs, or the skill folder when running from a bundle. */
export function ownerRoot(): string {
  const engineRoot = resolve(dirname(thisFile), "..");
  return !selfEntry().endsWith(".mjs") && isCheckoutRoot(engineRoot)
    ? resolve(dirname(engineRoot))
    : dirname(skillFile("SKILL.md"));
}
