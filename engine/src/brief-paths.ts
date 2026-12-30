import { pyRepr } from "./core/policy-text.ts";
import { pyPrintable } from "./host/text.ts";
import { pythonRegex } from "./parity/regex.ts";

const pathError = "pass normalized repo-relative globs in paths";

function hasNegatedClass(path: string): boolean {
  for (let start = path.indexOf("["); start !== -1; start = path.indexOf("[", start + 1)) {
    const end = path.indexOf("]", start + 1);
    if (end === -1) return false;
    if (end === start + 1) continue;
    if ("!^".includes(path.charAt(start + 1))) return true;
    if (!path.slice(start + 1, end).includes("/")) start = end;
  }
  return false;
}

// The launch bridge supplies display globs after brief_paths. Keep their spelling in the brief,
// but pass only canonical, repo-relative paths to the antibody selector.
export function briefMatchPaths(paths: unknown): string[] {
  if (!Array.isArray(paths)) throw new Error(pathError);
  return paths.map((path: unknown) => {
    if (typeof path !== "string" || !pyPrintable(path)) throw new Error(pathError);
    const relative = path.startsWith("./") ? path.slice(2) : path;
    const canonical = relative.endsWith("/") ? relative.slice(0, -1) : relative;
    const parts = canonical.split("/");
    if (
      canonical === "" ||
      path.startsWith("!") ||
      path.startsWith("~") ||
      relative.startsWith("/") ||
      path.includes("//") ||
      path.includes("\\") ||
      path.includes(":") ||
      parts.includes(".") ||
      parts.includes("..") ||
      hasNegatedClass(path)
    ) {
      throw new Error(pathError);
    }
    return canonical;
  });
}

/** Raw launch paths are converted once, before the compiler validates or displays them. */
export function launchBriefPaths(paths: readonly string[]): string[] {
  return paths.map((path) => {
    const posix = path.replaceAll("\\", "/");
    return posix.startsWith("./") ? posix.slice(2) : posix;
  });
}

// These characters are nonprintable regardless of the Unicode tables used by Python and Node.
const nonprintable = pythonRegex(String.raw`[\p{Cc}\p{Cf}\p{Cs}\p{Co}\p{Z}]`);

/** Ledger paths tolerate dot and empty segments but never backslashes or traversal. */
export function normalizedAntibodyPath(raw: unknown): string {
  if (
    typeof raw !== "string" ||
    !raw ||
    raw.startsWith("/") ||
    raw.startsWith("~") ||
    raw.includes("\\") ||
    raw.includes(":") ||
    nonprintable.test(raw.replaceAll(" ", "")) ||
    !pyPrintable(raw)
  )
    return "";
  const parts = raw.split("/");
  if (parts.includes("..")) return "";
  return parts.filter((part) => part !== "" && part !== ".").join("/");
}

export function briefPathError(paths: readonly string[]): string | undefined {
  for (const path of launchBriefPaths(paths)) {
    const relative = path.startsWith("./") ? path.slice(2) : path;
    const reason = hasNegatedClass(path)
      ? "negated character class; list the allowed characters instead"
      : relative === "" ||
          path.startsWith("!") ||
          path.includes("//") ||
          relative.split("/").includes(".")
        ? "glob cannot match normalized paths; write a normalized repo-relative glob without a leading !"
        : undefined;
    if (
      reason ||
      !pyPrintable(path) ||
      path.startsWith("/") ||
      path.startsWith("~") ||
      path.split("/").includes("..") ||
      path.includes(":")
    )
      return `replace the --paths entry ${pyRepr(path)} with a normalized repo-relative glob${reason ? ` (${reason})` : ""}`;
  }
  return undefined;
}
