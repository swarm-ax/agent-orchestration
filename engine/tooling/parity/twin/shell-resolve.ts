// Static shell variable/cd resolution and literal stdin recovery for `--observed -` / `--report -` (#618).
import { isAbsolute, resolve } from "node:path";

export type Env = Readonly<Record<string, string>>;
export interface Prefix {
  readonly env: Env;
  readonly here: string;
  readonly badCwd: boolean;
  readonly aliases: ReadonlySet<string>;
}

export const ORCH_PATH = /(?:^|\/)(?:scripts\/orch(?:\.py)?|orch\.py)$/u;
export const HEREDOC = /(?<!<)<<(-?)[ \t]*(["']?)(\w+)\2/gu;
const BAD = /[$`()*?[]/u;
const VAR_AT = /^\$(?:\{([A-Za-z_]\w*)\}|([A-Za-z_]\w*))/u;
const VAR_ALL = /\$(?:\{([A-Za-z_]\w*)\}|([A-Za-z_]\w*))/gu;
const ASSIGN =
  /^[ \t]*(?:export[ \t]+)?([A-Za-z_]\w*)=("[^"\n]*"|'[^'\n]*'|[^\s;&|()<>`'"]*)[ \t]*$/u;
const CD = /^[ \t]*cd[ \t]+("[^"\n]*"|'[^'\n]*'|[^\s;&|()<>`'"]+)[ \t]*$/u;
const CD_CMD = /(?:^|[;&|(\n{])[ \t]*(?:cd|pushd)(?:$|[ \t;&|)\n}])/u;

const envGet = (env: Env, name: string): string | undefined =>
  Object.hasOwn(env, name) ? env[name] : undefined;
const expandVars = (raw: string, env: Env): string =>
  raw.replaceAll(VAR_ALL, (full, a?: string, b?: string) => envGet(env, a ?? b ?? "") ?? full);
const unquoted = (text: string): string =>
  text.replaceAll(/'[^']*'|"[^"\\]*(?:\\.[^"\\]*)*"|\\./gu, (m) => " ".repeat(m.length));
const applyCd = (here: string, dir: string): string =>
  isAbsolute(here) || isAbsolute(dir) ? resolve(here, dir) : dir;

export function resolveVarAt(
  text: string,
  at: number,
  env: Env,
): { value: string; end: number } | undefined {
  const hit = VAR_AT.exec(text.slice(at));
  const value = hit ? envGet(env, hit[1] ?? hit[2] ?? "") : undefined;
  return hit === null || value === undefined ? undefined : { value, end: at + hit[0].length - 1 };
}

function literalValue(raw: string): string | undefined {
  const single = raw.startsWith("'") && raw.endsWith("'");
  const val = single || (raw.startsWith('"') && raw.endsWith('"')) ? raw.slice(1, -1) : raw;
  return BAD.test(val) || (!single && val.includes("\\")) ? undefined : val;
}

function cdTarget(raw: string, env: Env, home: string): string | undefined {
  if (raw.startsWith("'") && raw.endsWith("'")) {
    const val = raw.slice(1, -1);
    return val === "" || BAD.test(val) ? undefined : val;
  }
  if (raw.startsWith('"') && raw.endsWith('"')) {
    const inner = raw.slice(1, -1);
    if (/[`()\\]/u.test(inner)) return undefined;
    const exp = expandVars(inner, env);
    return exp === "" || BAD.test(exp) ? undefined : exp;
  }
  if (raw === "-" || /[`()\\*?[]/u.test(raw)) return undefined;
  if (!raw.includes("$")) return raw === "~" || raw.startsWith("~/") ? home + raw.slice(1) : raw;
  const exp = expandVars(raw, env);
  return exp === "" || /[$`()*?[\s]/u.test(exp) ? undefined : exp;
}

function splitTopLevel(prefix: string) {
  const bare = unquoted(prefix).replaceAll(/\$\{[^{}]*\}/gu, (m) => " ".repeat(m.length));
  const stmts: { text: string; ended: boolean }[] = [];
  let [start, depth] = [0, 0];
  for (let i = 0; i < bare.length; i++) {
    const ch = bare[i];
    if (ch === "(" || ch === "{") depth++;
    else if (ch === ")" || ch === "}") depth = Math.max(0, depth - 1);
    else if (depth === 0 && (ch === ";" || ch === "\n")) {
      stmts.push({ text: prefix.slice(start, i), ended: true });
      start = i + 1;
    }
  }
  stmts.push({ text: prefix.slice(start), ended: false });
  return { stmts, inGroup: depth > 0 };
}

function taint(stmt: string, env: Record<string, string>, aliases: Set<string>): boolean {
  const bare = unquoted(stmt);
  const hasOrch = stmt.includes("scripts/orch") || stmt.includes("orch.py");
  for (const [, n = ""] of bare.matchAll(/\b([A-Za-z_]\w*)\+?=/gu)) {
    delete env[n];
    if (hasOrch) aliases.add(n);
  }
  for (const [, n = ""] of bare.matchAll(/\bfor[ \t]+([A-Za-z_]\w*)\b/gu)) delete env[n];
  for (const [, r = ""] of bare.matchAll(/\b(?:unset|read)\b([^;&|\n)]*)/gu))
    for (const t of r.trim().split(/\s+/u)) if (/^[A-Za-z_]\w*$/u.test(t)) delete env[t];
  return CD_CMD.test(bare);
}

function trailingCd(text: string, env: Env, home: string, here: string) {
  const bare = unquoted(text);
  if (bare.includes("|") || !bare.includes("&&")) return { here, bad: CD_CMD.test(bare) };
  let [cur, start] = [here, 0];
  for (const m of bare.matchAll(/&&/gu)) {
    const part = text.slice(start, m.index);
    start = m.index + 2;
    const hit = CD.exec(part);
    if (hit?.[1] !== undefined) {
      const dir = cdTarget(hit[1], env, home);
      if (dir === undefined) return { here: cur, bad: true };
      cur = applyCd(cur, dir);
    } else if (CD_CMD.test(unquoted(part))) return { here: cur, bad: true };
  }
  return { here: cur, bad: CD_CMD.test(unquoted(text.slice(start))) };
}

export function resolvePrefix(prefix: string, cwd: string, home: string): Prefix {
  const env = Object.create(null) as Record<string, string>;
  env["HOME"] = home;
  const aliases = new Set<string>();
  let [here, badCwd] = [cwd, false];
  const { stmts, inGroup } = splitTopLevel(prefix);
  for (const { text, ended } of stmts) {
    const a = ended ? ASSIGN.exec(text) : null;
    const val = a?.[2] !== undefined ? literalValue(a[2]) : undefined;
    if (a?.[1] !== undefined && val !== undefined) {
      env[a[1]] = val;
      if (ORCH_PATH.test(val)) aliases.add(a[1]);
      continue;
    }
    const c = ended ? CD.exec(text) : null;
    if (c?.[1] !== undefined) {
      const dir = cdTarget(c[1], env, home);
      if (dir !== undefined) here = applyCd(here, dir);
      else badCwd = true;
      continue;
    }
    const cdBad = taint(text, env, aliases);
    if (!ended) {
      const res = inGroup ? { here, bad: true } : trailingCd(text, env, home, here);
      here = res.here;
      if (res.bad) badCwd = true;
    } else if (cdBad) badCwd = true;
  }
  return { env, here, badCwd, aliases };
}

export const needsStdin = (argv: readonly string[]): boolean =>
  argv.some(
    (a, i) =>
      a === "--observed=-" ||
      a === "--report=-" ||
      ((a === "--observed" || a === "--report") && argv[i + 1] === "-"),
  );

function lastPipe(before: string): string | undefined {
  const trimmed = before.trimEnd();
  if (!trimmed.endsWith("|") || trimmed.endsWith("||")) return undefined;
  const src = trimmed.slice(0, -1);
  const b = unquoted(src);
  return src.slice(Math.max(b.lastIndexOf(";"), b.lastIndexOf("&"), b.lastIndexOf("|")) + 1).trim();
}

function readHeredoc(
  rawRows: readonly string[],
  startRow: number,
  hit: RegExpExecArray,
  env: Env,
): string | undefined {
  const [, dash = "", quote = "", delim = ""] = hit;
  const body: string[] = [];
  for (let i = startRow + 1; i < rawRows.length; i++) {
    const norm = dash === "-" ? (rawRows[i] ?? "").replace(/^\t+/u, "") : (rawRows[i] ?? "");
    if (norm === delim) {
      const joined = body.join("\n") + (body.length > 0 ? "\n" : "");
      if (quote !== "") return joined;
      const exp = expandVars(joined, env);
      return exp.includes("$") || exp.includes("`") ? undefined : exp;
    }
    body.push(norm);
  }
  return undefined;
}

const pipeLiteral = (raw: string, env: Env): string | undefined => {
  if (raw.startsWith("'")) return raw.slice(1, -1);
  if (raw.includes("`")) return undefined;
  const exp = expandVars(raw.slice(1, -1), env);
  return exp.includes("$") ? undefined : exp;
};

export function recoverStdin(
  rawRows: readonly string[],
  startRow: number,
  header: string,
  col: number,
  env: Env,
): string | undefined {
  const hits = [...header.matchAll(HEREDOC)];
  if (hits.length > 1) return undefined;
  const pipeSrc = lastPipe(header.slice(0, col));
  if (hits.length === 1 && hits[0] !== undefined) {
    const onCall =
      hits[0].index > col && !/[;&|]/u.test(unquoted(header.slice(col, hits[0].index)));
    const catPipe = pipeSrc !== undefined && /^cat[ \t]+<<(-?)[ \t]*(["']?)(\w+)\2$/u.test(pipeSrc);
    if (onCall || catPipe) return readHeredoc(rawRows, startRow, hits[0], env);
  }
  if (pipeSrc === undefined) return undefined;
  const echoHit = /^echo[ \t]+('[^'\n]*'|"[^"\n]*")$/u.exec(pipeSrc);
  const printfHit = /^printf[ \t]+(?:'%s'|"%s"|%s)[ \t]+('[^'\n]*'|"[^"\n]*")$/u.exec(pipeSrc);
  const raw = echoHit?.[1] ?? printfHit?.[1];
  const val = raw === undefined ? undefined : pipeLiteral(raw, env);
  return val === undefined ? undefined : echoHit ? `${val}\n` : val;
}
