import { probeFile } from "../review/entry-e1.ts";
import { sameLandingAssets, sameLandingPolicy } from "./forge/effect-guard.ts";

export function assetsUnchanged(path: string, decided: string): (final?: boolean) => boolean {
  return (final = false) => {
    const file = probeFile(path);
    if (file.kind === "dangling") return false;
    const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
    const now = file.kind === "file" ? decoder.decode(file.bytes) : "";
    return final ? sameLandingPolicy(decided, now) : sameLandingAssets(decided, now);
  };
}
