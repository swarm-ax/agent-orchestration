import { homedir } from "node:os";
import { join } from "node:path";

import { record } from "../contracts.ts";

// Config editors for `orch mcp --install` (W3-04). Each returns the whole next file text and
// never sees a token: entries carry the URL plus a helper command or an environment-variable
// name. An entry of the same name that is not ours (a stdio `command`) is a conflict.

const MARKER = "ao-mcp-install";

type Edit =
  | { ok: true; next: string; changed: boolean; shown: string[] }
  | { ok: false; reason: string };

const otherName = "pass --name <other> or remove it";

function editJson(text: string, name: string, entry: Record<string, string>): Edit {
  let doc: unknown = {};
  try {
    if (text.trim() !== "") doc = JSON.parse(text);
  } catch {
    return { ok: false, reason: "config file is not valid JSON" };
  }
  if (!record(doc)) return { ok: false, reason: "config root is not an object" };
  const servers = doc.mcpServers ?? {};
  if (!record(servers)) return { ok: false, reason: "`mcpServers` is not an object" };
  const existing: unknown = Object.hasOwn(servers, name) ? servers[name] : undefined;
  if (existing !== undefined && !(record(existing) && existing.type === "http"))
    return { ok: false, reason: `\`mcpServers.${name}\` is not an HTTP entry; ${otherName}` };
  const merged = { ...(record(existing) ? existing : {}), ...entry };
  if (JSON.stringify(existing) === JSON.stringify(merged))
    return { ok: true, next: text, changed: false, shown: [] };
  servers[name] = merged;
  doc.mcpServers = servers;
  const indent = text.includes('\n\t"') ? "\t" : 2;
  const shown = JSON.stringify({ [name]: entry }, null, 2).split("\n");
  return { ok: true, next: JSON.stringify(doc, null, indent) + "\n", changed: true, shown };
}

function unquote(part: string): string {
  const trimmed = part.trim();
  const quoted = trimmed.length >= 2 && (trimmed.startsWith('"') || trimmed.startsWith("'"));
  return quoted ? trimmed.slice(1, -1) : trimmed;
}

// The dotted name a `[table]` header opens, quotes removed.
function tableName(line: string): string {
  const inner = line.slice(1, line.indexOf("]"));
  return inner.split(".").map(unquote).join(".");
}

// A key outside our table that defines `mcp_servers.<name>` (inline or dotted) or all of
// `mcp_servers` at once cannot be edited line by line.
function inlineConflict(table: string, line: string, own: string): boolean {
  const eq = line.indexOf("=");
  if (eq === -1 || line.startsWith("#") || table === own || table.startsWith(own + "."))
    return false;
  const key = [table, line.slice(0, eq)]
    .filter((part) => part !== "")
    .flatMap((part) => part.split(".").map(unquote))
    .join(".");
  return key === "mcp_servers" || key === own || key.startsWith(own + ".");
}

type Block = { start: number; end: number } | string;

function findBlock(lines: readonly string[], own: string): Block {
  let start = -1;
  let end = lines.length;
  let table = "";
  for (const [index, raw] of lines.entries()) {
    const line = raw.trim();
    if (line.startsWith("[")) {
      if (start !== -1 && end === lines.length) end = index;
      table = line.startsWith("[[") ? "" : tableName(line);
      if (table !== own) continue;
      if (start !== -1) return `\`[${own}]\` is defined twice`;
      start = index;
      end = lines.length;
      continue;
    }
    if (inlineConflict(table, line, own)) return `inline \`${own}\` definition; edit it by hand`;
    if (table === own && unquote(line.slice(0, Math.max(line.indexOf("="), 0))) === "command")
      return `\`[${own}]\` is a stdio entry; ${otherName}`;
  }
  while (start !== -1 && end > start + 1 && (lines[end - 1] ?? "").trim() === "") end -= 1;
  return { start, end };
}

function editToml(text: string, name: string, url: string, envVar: string): Edit {
  const own = `mcp_servers.${name}`;
  const block = [
    `[${own}]`,
    `# ${MARKER}: written by orch mcp --install; the bearer comes from $${envVar}`,
    `url = ${JSON.stringify(url)}`,
    `bearer_token_env_var = ${JSON.stringify(envVar)}`,
  ];
  // A multi-line string can hold text that looks like a table header, so any file with one
  // (or with CRLF endings) is left to the user.
  if (text.includes("\r") || text.includes('"""') || text.includes("'''"))
    return { ok: false, reason: "the TOML file has CRLF endings or a multi-line string" };
  const lines = text.split("\n");
  const found = findBlock(lines, own);
  if (typeof found === "string") return { ok: false, reason: found };
  if (found.start === -1) {
    const gap = text === "" ? "" : text.endsWith("\n") ? "\n" : "\n\n";
    return { ok: true, next: text + gap + block.join("\n") + "\n", changed: true, shown: block };
  }
  const current = lines.slice(found.start, found.end);
  const ours = new Map<string, string>([
    ["url", block[2] ?? ""],
    ["bearer_token_env_var", block[3] ?? ""],
  ]);
  const kept = current.slice(1).filter((line) => !line.startsWith(`# ${MARKER}: written by`));
  const keyOf = (line: string): string => unquote(line.slice(0, Math.max(line.indexOf("="), 0)));
  const rest = kept.filter((line) => !ours.has(keyOf(line)));
  const merged = [current[0] ?? "", block[1] ?? "", ...ours.values(), ...rest];
  if (current.join("\n") === merged.join("\n"))
    return { ok: true, next: text, changed: false, shown: [] };
  lines.splice(found.start, found.end - found.start, ...merged);
  return { ok: true, next: lines.join("\n"), changed: true, shown: block };
}

const TOKEN_ENV = "AO_MCP_BEARER";
type Env = NodeJS.ProcessEnv;
export type Harness = {
  path: (env: Env) => string;
  edit: (text: string, name: string, url: string, helper: Helper) => Edit;
  next?: (helper: Helper) => string;
};
type Helper = (mode: "headers" | "token") => string;

const nonEmpty = (value: string | undefined): string | undefined =>
  value === undefined || value === "" ? undefined : value;
const home = (env: Env): string => nonEmpty(env.HOME) ?? homedir();

// User-level config per harness id (the ids the lifecycle installer already uses).
export const harnesses: Record<string, Harness> = {
  claude: {
    path: (env) => join(nonEmpty(env.CLAUDE_CONFIG_DIR) ?? home(env), ".claude.json"),
    edit: (text, name, url, helper) =>
      editJson(text, name, { type: "http", url, headersHelper: helper("headers") }),
  },
  codex: {
    path: (env) => join(nonEmpty(env.CODEX_HOME) ?? join(home(env), ".codex"), "config.toml"),
    edit: (text, name, url) => editToml(text, name, url, TOKEN_ENV),
    next: (helper) =>
      `action: export ${TOKEN_ENV}="$(${helper("token")})" in the shell that starts Codex, and again after each daemon restart (the bearer rotates)`,
  },
};

const shQuote = (value: string): string => `'${value.replaceAll("'", `'\\''`)}'`;
export const hasControl = (value: string): boolean =>
  value.split("").some((char) => char.charCodeAt(0) < 0x20 || char.charCodeAt(0) === 0x7f);

export function helperFor(engineDir: string, launcher?: string): Helper {
  if (launcher !== undefined) {
    const script = shQuote(launcher);
    return (mode) => `sh ${script} mcp --token-helper ${mode}`;
  }
  const node = shQuote(join(engineDir, "node_modules", ".bin", "node"));
  const cli = shQuote(join(engineDir, "src", "cli.ts"));
  return (mode) => `n=${node}; [ -x "$n" ] || n=node; exec "$n" ${cli} mcp --token-helper ${mode}`;
}
