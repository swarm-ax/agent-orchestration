import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import process from "node:process";

import { record } from "../contracts.ts";
import { runtimePath } from "../daemon-client.ts";
import { socketPath } from "../daemon-path.ts";
import { isCheckoutRoot, selfEntry } from "../self-entry.ts";
import { skillFile } from "../skill-dir.ts";
import { harnesses, hasControl, helperFor, type Harness } from "./install-config.ts";
import { gitProbe, gitRefusal, realTarget, type GitProbe } from "./install-git.ts";

// `orch mcp --install --transport http --harness <h> [--dry-run]` (W3-04): writes the daemon's
// loopback URL and a token helper (Claude Code `headersHelper`) or an environment-variable
// reference (Codex `bearer_token_env_var`) into the harness's user-level config. The token is
// never read for this and never written: it stays in the daemon's 0600 runtime file. A target
// inside a git worktree or tracked by git is refused, so the bearer path never enters a repo.

const DEFAULT_NAME = "agent-orchestration";

type Env = NodeJS.ProcessEnv;

function readRuntime(file: string): Record<string, unknown> | string {
  const start = `action: start the daemon with \`orch daemon --foreground --http-port <port>\``;
  const stat = lstatSync(file, { throwIfNoEntry: false });
  if (stat === undefined) return `no daemon runtime file at ${file}; ${start}, or pass --url`;
  if (!stat.isFile() || stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0)
    return `unsafe runtime file ${file}; action: restart the daemon so it rewrites the file with mode 0600`;
  try {
    const data: unknown = JSON.parse(readFileSync(file, "utf8"));
    if (record(data)) return data;
  } catch {
    // Reported below.
  }
  return `unreadable runtime file ${file}; ${start}`;
}

function loopbackUrl(raw: unknown): string | undefined {
  if (typeof raw !== "string" || !URL.canParse(raw)) return undefined;
  const url = new URL(raw);
  const host = url.hostname === "127.0.0.1" || url.hostname === "localhost";
  const plain = url.search === "" && url.hash === "" && url.username === "" && url.password === "";
  return url.protocol === "http:" && host && url.port !== "" && url.pathname === "/mcp" && plain
    ? url.href
    : undefined;
}

const nameChars = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-_";
const validName = (name: string): boolean =>
  name.length > 0 &&
  name.length <= 64 &&
  name !== "__proto__" &&
  name.split("").every((char) => nameChars.includes(char));

export type InstallOptions = {
  harness: string;
  name?: string;
  url?: string;
  dryRun?: boolean;
  env?: Env;
  runtime?: string;
  engineDir?: string;
  probe?: GitProbe;
};

type InstallResult = {
  status: "changed" | "unchanged" | "refused";
  path: string;
  diff: string;
  reason: string | null;
  next: string | null;
};

function resolveUrl(options: InstallOptions): string {
  if (options.url !== undefined) {
    const url = loopbackUrl(options.url);
    if (url === undefined)
      throw new Error("--url must be http://127.0.0.1:<port>/mcp or http://localhost:<port>/mcp");
    return url;
  }
  const data = readRuntime(options.runtime ?? defaultRuntime());
  if (typeof data === "string") throw new Error(data);
  const url = loopbackUrl(data.http_url);
  if (url === undefined)
    throw new Error(
      "the daemon runtime file has no loopback http_url; action: restart the daemon with --http-port <port>",
    );
  return url;
}

function writeConfig(path: string, next: string): void {
  const real = realTarget(path) ?? path;
  const stat = statSync(real, { throwIfNoEntry: false });
  if (stat === undefined) mkdirSync(dirname(real), { recursive: true, mode: 0o700 });
  const mode = stat === undefined ? 0o600 : stat.mode & 0o7777;
  const temp = `${real}.${process.pid}.tmp`;
  writeFileSync(temp, next, { encoding: "utf8", mode, flag: "wx" });
  chmodSync(temp, mode);
  renameSync(temp, real);
}

function plan(options: InstallOptions, harness: Harness, path: string) {
  const env = options.env ?? process.env;
  const name = options.name ?? DEFAULT_NAME;
  if (!validName(name)) throw new Error("--name takes 1 to 64 letters, digits, '-' or '_'");
  if (env.AO_MCP_TRANSPORT === "stdio")
    throw new Error(
      "AO_MCP_TRANSPORT=stdio turns the HTTP route off; action: unset it, or keep the stdio registration",
    );
  const refusal = gitRefusal(path, env, options.probe ?? gitProbe);
  if (refusal !== undefined)
    throw new Error(`${refusal}; action: register in a user-level config outside any repository`);
  const engineDir = resolve(options.engineDir ?? join(import.meta.dirname, "..", ".."));
  if (hasControl(engineDir)) throw new Error("the engine path contains control characters");
  const launcher =
    options.engineDir === undefined && (selfEntry().endsWith(".mjs") || !isCheckoutRoot(engineDir))
      ? skillFile("scripts/orch", env)
      : undefined;
  if (launcher !== undefined && hasControl(launcher))
    throw new Error("the launcher path contains control characters");
  const helper = helperFor(engineDir, launcher);
  const before = existsSync(path) ? readFileSync(path, "utf8") : "";
  const edit = harness.edit(before, name, resolveUrl(options), helper);
  if (!edit.ok)
    throw new Error(`${edit.reason}; action: fix ${path} by hand or pass --name <other>`);
  return { edit, next: harness.next?.(helper) ?? null };
}

export function installMcp(options: InstallOptions): InstallResult {
  const harness = Object.hasOwn(harnesses, options.harness)
    ? harnesses[options.harness]
    : undefined;
  const path = harness === undefined ? "" : resolve(harness.path(options.env ?? process.env));
  try {
    if (harness === undefined)
      throw new Error(`unknown harness; pass --harness ${Object.keys(harnesses).join("|")}`);
    const { edit, next } = plan(options, harness, path);
    if (!edit.changed) return { status: "unchanged", path, diff: "", reason: null, next };
    // Only our own entry is shown: a diff would print neighbouring lines, and those can hold
    // another server's bearer.
    const diff = `--- ${path}\n${edit.shown.map((line) => `+ ${line}`).join("\n")}\n`;
    if (options.dryRun !== true) writeConfig(path, edit.next);
    return { status: "changed", path, diff, reason: null, next };
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return { status: "refused", path, diff: "", reason, next: null };
  }
}

// The daemon's runtime file next to its socket; socketPath checks the directory is private.
const defaultRuntime = (): string => runtimePath(socketPath(false));

// Prints the bearer (`token`) or `{"Authorization": "Bearer …"}` (`headers`) from the runtime file.
export function tokenHelper(
  mode: string,
  runtime?: string,
): { code: number; out: string; err: string } {
  if (mode !== "headers" && mode !== "token")
    return { code: 2, out: "", err: "action: pass --token-helper headers|token\n" };
  let data: Record<string, unknown> | string;
  try {
    data = readRuntime(runtime ?? defaultRuntime());
  } catch (error) {
    data = error instanceof Error ? error.message : String(error);
  }
  if (typeof data === "string") return { code: 1, out: "", err: data + "\n" };
  const token = data.token;
  if (typeof token !== "string" || token === "")
    return { code: 1, out: "", err: "no token in the runtime file; action: restart the daemon\n" };
  const out = mode === "token" ? token : JSON.stringify({ Authorization: `Bearer ${token}` });
  return { code: 0, out: out + "\n", err: "" };
}
