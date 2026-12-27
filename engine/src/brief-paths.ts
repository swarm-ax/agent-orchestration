import { pyPrintable } from "./host/text.ts";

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
      relative.startsWith("/") ||
      relative.startsWith("~") ||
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
