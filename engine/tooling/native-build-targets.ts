import { createRequire } from "node:module";
import { dirname } from "node:path";

export const GLIBC_FLOORS = {
  "linux-x64-gnu": "2.35",
  "linux-arm64-gnu": "2.34",
};

export const targets = {
  "linux-x64-gnu": `x86_64-linux-gnu.${GLIBC_FLOORS["linux-x64-gnu"]}`,
  "linux-x64-musl": "x86_64-linux-musl",
  "linux-arm64-gnu": `aarch64-linux-gnu.${GLIBC_FLOORS["linux-arm64-gnu"]}`,
  "linux-arm64-musl": "aarch64-linux-musl",
  "darwin-arm64": "aarch64-macos",
};

export type Target = keyof typeof targets;

export function isTarget(value: string): value is Target {
  return Object.hasOwn(targets, value);
}

export function crossTargetOptions(target: Target): NodeJS.ProcessEnv {
  const require = createRequire(new URL("./cross/package.json", import.meta.url));
  const pack = dirname(require.resolve(`@scriptc/runtime-${target}/runtime-pack.json`));
  return { SCRIPTC_TARGET: targets[target], SCRIPTC_RUNTIME_PACK: pack };
}
