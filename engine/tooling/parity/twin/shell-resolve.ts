// Static shell variable/cd resolution and literal stdin recovery for `--observed -` (#618).
import { isAbsolute, resolve } from "node:path";

export type Env = Readonly<Record<string, string>>;

const ASSIGN = /(?:^|[;&|\n(]|\bexport )[ \t]*([A-Za-z_]\w*)=("[^"\n]*"|'[^'\n]*'|[^\s;&|()]*)/gmu;
const CHDIR = /(?:^|[;&\n])[ \t]*cd[ \t]+("[^"\n]*"|'[^'\n]*'|[^\s;&|]+)/gmu;
const VAR_AT = /^\$(?:\{([A-Za-z_]\w*)\}|([A-Za-z_]\w*))/u;
const VAR_ALL = /\$(?:\{([A-Za-z_]\w*)\}|([A-Za-z_]\w*))/gu;

const expandVars = (raw: string, env: Env): string =>
  raw.replaceAll(VAR_ALL, (full, a?: string, b?: string) => env[a ?? b ?? ""] ?? full);

export function resolveVarAt(
  text: string,
  at: number,
  env: Env,
): { value: string; end: number } | undefined {
  const hit = VAR_AT.exec(text.slice(at));
  const value = hit ? env[hit[1] ?? hit[2] ?? ""] : undefined;
  return hit === null || value === undefined ? undefined : { value, end: at + hit[0].length - 1 };
}

const unquote = (raw: string, env: Env): string => {
  if (raw.startsWith("'") && raw.endsWith("'")) return raw.slice(1, -1);
  const inner = raw.startsWith('"') && raw.endsWith('"') ? raw.slice(1, -1) : raw;
  return expandVars(inner, env);
};

export function resolvePrefix(
  prefix: string,
  cwd: string,
  home: string,
): { env: Env; here: string } {
  const env: Record<string, string> = { HOME: home };
  let here = cwd;
  for (const [, name = "", raw = ""] of prefix.matchAll(ASSIGN)) env[name] = unquote(raw, env);
  for (const [, raw = ""] of prefix.matchAll(CHDIR)) {
    let dir = unquote(raw, env);
    if (dir.includes("$") || dir.includes("`")) continue;
    if (dir === "~" || dir.startsWith("~/")) dir = home + dir.slice(1);
    here = isAbsolute(here) || isAbsolute(dir) ? resolve(here, dir) : dir;
  }
  return { env, here };
}

export const needsObservedStdin = (argv: readonly string[]): boolean =>
  argv.some((arg, i) => arg === "--observed=-" || (arg === "--observed" && argv[i + 1] === "-"));

function heredocBody(line: string, headerLine: string, env: Env): string | undefined {
  const match = /(?<!<)<<(-?)[ \t]*(["']?)(\w+)\2/u.exec(headerLine);
  if (match === null) return undefined;
  const [, dash = "", quote = "", delim = ""] = match;
  const rows = line.split("\n");
  const start = rows.indexOf(headerLine);
  if (start < 0) return undefined;
  const body: string[] = [];
  for (let i = start + 1; i < rows.length; i++) {
    const row = rows[i] ?? "";
    if ((dash === "-" ? row.replace(/^\t+/u, "") : row) === delim) {
      const joined = body.join("\n") + (body.length > 0 ? "\n" : "");
      if (quote !== "") return joined;
      const expanded = expandVars(joined, env);
      return expanded.includes("$") || expanded.includes("`") ? undefined : expanded;
    }
    body.push(dash === "-" ? row.replace(/^\t+/u, "") : row);
  }
  return undefined;
}

export function recoverStdin(
  line: string,
  shown: string,
  index: number,
  env: Env,
): string | undefined {
  const lineStart = shown.lastIndexOf("\n", index) + 1;
  const lineEnd = shown.indexOf("\n", index);
  const header = shown.slice(lineStart, lineEnd < 0 ? shown.length : lineEnd);
  const hd = heredocBody(line, header, env);
  if (hd !== undefined) return hd;
  const before = shown.slice(lineStart, index).trimEnd();
  if (!before.endsWith("|")) return undefined;
  const pipeSrc =
    before
      .slice(0, -1)
      .split(/[;&\n]/u)
      .at(-1)
      ?.trim() ?? "";
  const echoHit = /^echo[ \t]+('[^']*'|"[^"]*")$/u.exec(pipeSrc);
  if (echoHit?.[1] !== undefined) {
    const val = unquote(echoHit[1], env);
    return val.includes("$") || val.includes("`") ? undefined : `${val}\n`;
  }
  const printfHit = /^printf[ \t]+(?:'%s'|"%s"|%s)[ \t]+('[^']*'|"[^"]*")$/u.exec(pipeSrc);
  if (printfHit?.[1] !== undefined) {
    const val = unquote(printfHit[1], env);
    return val.includes("$") || val.includes("`") ? undefined : val;
  }
  return undefined;
}
