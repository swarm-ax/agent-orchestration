import { resolve } from "node:path";

import { loadAssets, type ReadBytes } from "../../core/entry.ts";
import { readRegularFile } from "../../regular-file.ts";
import { DEFAULT_SEVERITY_LINES, scaleLines } from "../selection/severity.ts";
import { canonicalHelp } from "./canonical-help.ts";
import { helpText, mayColourUsage } from "./help.ts";

type Vars = Readonly<Record<string, string | undefined>>;
const defaultRead: ReadBytes = (path) => {
  try {
    return readRegularFile(path);
  } catch (e) {
    if (e instanceof Error && "code" in e && e.code === "ENOENT") return undefined;
    throw e;
  }
};
function assetsArg(argv: readonly string[], fallback: string): string {
  let path = fallback;
  for (let i = 0; i < argv.length; i++) {
    const t = argv[i] ?? "";
    if (t === "--") break;
    if (t === "--assets" && i + 1 < argv.length) path = argv[++i] ?? path;
    else if (t.startsWith("--assets=")) path = t.slice(9);
  }
  return path;
}
/** Active P0..P4 scale lines; falls back to defaults on any assets/harness error. */
export function severityGuidance(
  argv: readonly string[],
  env: Vars,
  cwd: string,
  assetsPath: string,
  read: ReadBytes = defaultRead,
): string {
  const raw = assetsArg(argv, assetsPath);
  if (raw === "") return DEFAULT_SEVERITY_LINES.join("\n");
  const chosen = resolve(cwd, raw);
  try {
    const loaded = loadAssets(chosen, read);
    if (!loaded.ok) return DEFAULT_SEVERITY_LINES.join("\n");
    return scaleLines(loaded.assets, { cwd, assetsPath: chosen, env }).join("\n");
  } catch {
    return DEFAULT_SEVERITY_LINES.join("\n");
  }
}
const LOG_REVERT =
  "\nrevert: --event revert --ref ITEM [--pr-head SHA] [--revert-sha SHA] [--note TEXT]";
/** Help for `log`, `failure`, `retro-check`, adding revert note / severity scale with `--full`. */
export function commandHelpWithSeverity(
  command: "log" | "failure" | "retro-check",
  argv: readonly string[],
  env: Vars,
  cwd: string,
  assetsPath: string,
  read: ReadBytes = defaultRead,
): string | undefined {
  if (mayColourUsage(env)) return undefined;
  const base =
    command === "failure"
      ? canonicalHelp("failure", ["--help"])
      : helpText(command, ["--help"], env);
  if (base === undefined || !argv.includes("--full")) return base;
  const scale = severityGuidance(argv, env, cwd, assetsPath, read);
  return `${base}${command === "log" ? `${LOG_REVERT}\n` : ""}\n${scale}\n`;
}
