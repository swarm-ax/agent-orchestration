// Python's `os.path.expanduser` and `abspath`, for POSIX paths.
/** `posixpath.join(a, b)`. */
export const pyJoin = (a: string, b: string): string =>
  b.startsWith("/") ? b : a === "" || a.endsWith("/") ? a + b : `${a}/${b}`;

/** `posixpath.normpath`: two leading slashes stay, `..` is lexical. */
export function pyNormpath(path: string): string {
  const lead =
    path.startsWith("//") && !path.startsWith("///") ? "//" : path.startsWith("/") ? "/" : "";
  const parts: string[] = [];
  for (const part of path.split("/")) {
    if (part === "" || part === ".") continue;
    if (part !== ".." || (lead === "" && (parts.length === 0 || parts.at(-1) === "..")))
      parts.push(part);
    else parts.pop();
  }
  return lead + parts.join("/") || ".";
}

/**
 * `os.path.expanduser(raw)` with the caller's `HOME`. `undefined` when Python would read the
 * password database (`~other`, or no `HOME`): the caller decides how to defer.
 */
export function expandUser(raw: string, home: string | undefined): string | undefined {
  if (!raw.startsWith("~")) return raw;
  if ((raw.length > 1 && raw[1] !== "/") || home === undefined) return undefined;
  let user = home;
  while (user.endsWith("/")) user = user.slice(0, -1);
  return user + raw.slice(1) || "/";
}

/** `os.path.abspath(os.path.expanduser(raw))` from `cwd`; `undefined` as `expandUser`. */
export function absPath(raw: string, cwd: string, home: string | undefined): string | undefined {
  const path = expandUser(raw, home);
  return path === undefined ? undefined : pyNormpath(pyJoin(cwd, path));
}
