import { shellQuote } from "../commands-dispatch/pycompat.ts";

/** Keep an explicit assets path on the discovery command printed by a hold. */
export function withAssetsFlag(stdout: string, assetsArg: string | undefined): string {
  if (assetsArg === undefined) return stdout;
  const opt = ` --assets ${shellQuote(assetsArg)}`;
  return stdout
    .split("\n")
    .map((line) => {
      const at = line.startsWith("action: ") ? line.indexOf("scripts/orch discover ") : -1;
      if (at < 0) return line;
      const end = line.indexOf(")", at);
      if (end >= 0) return `${line.slice(0, end)}${opt}${line.slice(end)}`;
      const rep = line.indexOf("--replace", at);
      return rep < 0 ? line : `${line.slice(0, rep + 9)}${opt}${line.slice(rep + 9)}`;
    })
    .join("\n");
}
