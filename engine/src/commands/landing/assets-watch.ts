import { probeFile } from "../review/entry-e1.ts";
import { sameLandingAssets } from "./forge/effect-guard.ts";

export function assetsUnchanged(path: string, decided: string): () => boolean {
  return () => {
    const file = probeFile(path);
    if (file.kind === "dangling") return false;
    const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
    return sameLandingAssets(decided, file.kind === "file" ? decoder.decode(file.bytes) : "");
  };
}
