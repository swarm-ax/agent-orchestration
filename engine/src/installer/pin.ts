import { lstatSync, readFileSync, statSync } from "node:fs";

import { InstallError, isSha256, isTarget, isVersion } from "./manifest.ts";

const MAX_BYTES = 4096;

function invalid(detail: string): never {
  throw new InstallError("pin_mismatch", `Invalid engine.txt: ${detail}`);
}

/** The text of an `engine.txt`, or `undefined` when there is none. */
export function readPins(path: string): string | undefined {
  if (lstatSync(path, { throwIfNoEntry: false }) === undefined) return undefined;
  const found = statSync(path, { throwIfNoEntry: false });
  if (found?.isFile() !== true || found.size > MAX_BYTES)
    return invalid("not a small regular file");
  return readFileSync(path, "utf8");
}

/** Parses `<engine_version> <target> <sha256>` lines: one version, each target once. */
function parsePins(text: string): { version: string; digests: ReadonlyMap<string, string> } {
  const digests = new Map<string, string>();
  let pinned: string | undefined;
  if (!text.endsWith("\n")) return invalid("the last line has no newline");
  for (const [index, line] of text.slice(0, -1).split("\n").entries()) {
    const [version = "", target = "", sha256 = "", ...rest] = line.split(" ");
    const valid = isVersion(version) && isTarget(target) && isSha256(sha256) && rest.length === 0;
    if (!valid || digests.has(target) || version !== (pinned ?? version))
      return invalid(`line ${index + 1}`);
    pinned = version;
    digests.set(target, sha256);
  }
  return { version: pinned ?? "", digests };
}

export function checkPin(text: string, version: string, target: string, sha256: string): void {
  const pins = parsePins(text);
  if (pins.version !== version || pins.digests.get(target) !== sha256)
    throw new InstallError(
      "pin_mismatch",
      `engine.txt does not pin ${version} ${target} ${sha256}`,
    );
}
