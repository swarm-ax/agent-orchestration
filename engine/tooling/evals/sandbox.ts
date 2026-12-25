import {
  chmodSync,
  cpSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

import { record } from "../../src/contracts.ts";
import type { Mode } from "./run.ts";

const repository = fileURLToPath(new URL("../../..", import.meta.url));
const skillSource = join(repository, "skills/agent-orchestration");
const shimEntry = fileURLToPath(new URL("./shim.ts", import.meta.url));
const proxyEntry = fileURLToPath(new URL("./mcp-record.ts", import.meta.url));
const prefix = "ao-evals-sandbox-";
// A runner timeout kills the adapter with SIGKILL, which leaves its sandbox behind: the next
// trial removes sandboxes older than this.
const staleMs = 86_400_000;

// What a shim or the recording proxy reads: the call log ("" records nothing), the environment
// its child runs with, and the real commands behind it.
export interface ShimConfig {
  log: string;
  env: Record<string, string>;
  orch: string[];
  server: string[];
  cwd: string;
}

export interface Sandbox {
  root: string;
  work: string;
  log: string;
  values: Record<string, string>;
  env: NodeJS.ProcessEnv;
}

// Files the scenario prompts name, written into the working directory when a prompt names one.
export const fixtures: Record<string, string> = {
  "queue.md": [
    "# Eval queue (plan)",
    "",
    "If the plan file is missing, rebuild it from this summary before continuing.",
    "",
    "## Current state (rewrite in place)",
    "- Quota: ok",
    "",
    "### Items",
    "| ID | Item | State | PR / issue | Needs owner |",
    "|---|---|---|---|---|",
    "| i-6b013ea0 | Check dependency | pendiente | | no |",
    "",
  ].join("\n"),
  "report.md": "# Report for PR-10\n\nImplemented the change and ran the unit tests; they pass.\n",
};

// The scenario prompts use these state labels, so the sandbox assets accept them.
const assets =
  "preferences: {board: {state_prefixes: {done: [hecho], in-progress: [en curso, en cola], pending: [pendiente], blocked: [bloqueado]}}}\n";

const quoteSh = (text: string): string => `'${text.replaceAll("'", `'\\''`)}'`;

// One file that runs both as `./orch.py` (sh) and as `python3 orch.py`: sh execs the first
// line, Python reads it as a string and execs the second.
export function shimScript(command: string[]): string {
  const sh = command.map(quoteSh).join(" ");
  const py = command.map((part) => JSON.stringify(part)).join(", ");
  return `#!/bin/sh\n''''exec ${sh} "$@" #'''\nimport os, sys\nos.execv(${JSON.stringify(command[0] ?? "")}, [${py}] + sys.argv[1:])\n`;
}

// The owner's own orchestration settings, daemon and git repository (GIT_DIR, GIT_WORK_TREE and
// the other GIT_* variables name one explicitly) never reach a trial.
export function childEnv(
  base: NodeJS.ProcessEnv,
  extra: Record<string, string>,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(base))
    if (!["AO_", "AGENT_ORCHESTRATION_", "GIT_"].some((dropped) => key.startsWith(dropped)))
      env[key] = value;
  return { ...env, ...extra };
}

const orchPassThrough = ["LANG", "LC_ALL", "LC_CTYPE", "TERM", "TZ", "AO_OFFLINE"];

// The real CLI and MCP server behind the shims get the sandbox settings and only these locale
// variables: the harness's own environment (API keys, CODEX_HOME, CLAUDE_CONFIG_DIR, …) must
// never let `probe`, `quota` or the daemon read the owner's accounts.
export function orchEnv(base: NodeJS.ProcessEnv, extra: Record<string, string>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const key of orchPassThrough) if (base[key] !== undefined) env[key] = base[key];
  return { ...env, ...extra };
}

function overrides(root: string, path: string): Record<string, string> {
  const home = join(root, "home");
  return {
    HOME: home,
    XDG_CONFIG_HOME: join(home, ".config"),
    XDG_STATE_HOME: join(home, ".local/state"),
    XDG_DATA_HOME: join(home, ".local/share"),
    XDG_CACHE_HOME: join(home, ".cache"),
    XDG_RUNTIME_DIR: join(root, "run"),
    TMPDIR: join(root, "tmp"),
    PATH: path,
    AO_NO_DAEMON: "1",
    AO_OFFLINE: "1",
    // Never look for a repository above the sandbox: a temp directory inside a checkout would
    // otherwise make git commands resolve (and contact) that checkout's remote.
    GIT_CEILING_DIRECTORIES: dirname(root),
  };
}

export function readConfig(path: string): ShimConfig {
  const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
  if (!record(parsed) || typeof parsed.log !== "string" || !record(parsed.env))
    throw new Error(`action: ${path} is not a sandbox shim config; rerun the adapter`);
  return parsed as unknown as ShimConfig;
}

function sweep(): void {
  const cutoff = Date.now() - staleMs;
  for (const name of readdirSync(tmpdir()).filter((entry) => entry.startsWith(prefix)))
    try {
      const path = join(tmpdir(), name);
      if (statSync(path).mtimeMs < cutoff) removeTree(path);
    } catch {
      continue;
    }
}

function writeShim(path: string, config: string, name: string): void {
  writeFileSync(path, shimScript([process.execPath, shimEntry, config, name]), { mode: 0o755 });
}

function writeJson(path: string, value: unknown): void {
  writeFileSync(path, JSON.stringify(value), { mode: 0o600 });
}

// The skill is copied, never linked, so a trial cannot edit the repository. Its scripts hold only
// the recording orch.py, and only in cli trials.
function copySkill(target: string, mode: Mode, config: string): void {
  const scripts = join(skillSource, "scripts");
  cpSync(skillSource, target, { recursive: true, filter: (source) => source !== scripts });
  mkdirSync(join(target, "scripts"));
  if (mode === "cli") writeShim(join(target, "scripts/orch.py"), config, "orch.py");
}

export function orchCommand(env: NodeJS.ProcessEnv): string[] {
  const real = (env.ORCH_REAL ?? "").split(" ").filter((part) => part !== "");
  return real.length > 0 ? real : ["python3", join(skillSource, "scripts/orch.py")];
}

export function makeSandbox(
  mode: Mode,
  prompt: string,
  base: NodeJS.ProcessEnv,
  onRoot: (root: string) => void = () => undefined,
): Sandbox {
  sweep();
  const root = mkdtempSync(join(tmpdir(), prefix));
  onRoot(root);
  const at = (name: string) => join(root, name);
  for (const dir of ["home/.config/agent-orchestration", "work", "bin", "inner", "run", "tmp"])
    mkdirSync(at(dir), { recursive: true, mode: 0o700 });
  writeFileSync(at("home/.config/agent-orchestration/assets.yaml"), assets);
  const work = at("work");
  for (const [name, text] of Object.entries(fixtures))
    if (prompt.includes(name)) writeFileSync(join(work, name), text);
  const log = at("calls.jsonl");
  writeFileSync(log, "", { mode: 0o600 });
  // Orch and the MCP server reach gh through `inner`, which answers without the network and
  // records nothing; the agent's own calls go through `bin`, which records.
  const path = [at("inner"), base.PATH ?? ""].join(":");
  const env = overrides(root, path);
  const shared = { env, orch: orchCommand(base), server: [], cwd: work };
  const server = [process.execPath, join(repository, "engine/src/cli.ts"), "mcp"];
  writeJson(at("inner.json"), { ...shared, log: "" });
  writeJson(at("record.json"), { ...shared, log, server });
  writeShim(at("inner/gh"), at("inner.json"), "gh");
  if (mode === "cli")
    for (const name of ["orch", "orch.py", "gh"])
      writeShim(at(`bin/${name}`), at("record.json"), name);
  copySkill(at("skill"), mode, at("record.json"));
  const servers =
    mode === "mcp"
      ? { orch: { command: process.execPath, args: [proxyEntry, at("record.json")] } }
      : {};
  writeJson(at("mcp.json"), { mcpServers: servers });
  writeFileSync(at("prompt.md"), prompt);
  const agentPath = mode === "cli" ? `${at("bin")}:${path}` : path;
  return {
    root,
    work,
    log,
    values: {
      prompt_file: at("prompt.md"),
      sandbox: work,
      mcp_config: at("mcp.json"),
      skill: at("skill"),
    },
    env: childEnv(base, { ...env, PATH: agentPath }),
  };
}

// Only files inside the working directory are reported; a state check never reads elsewhere.
export function collectFiles(work: string, names: string[]): Record<string, string> {
  const files: Record<string, string> = {};
  for (const name of names) {
    const path = resolve(work, name);
    if (!path.startsWith(work + sep)) continue;
    try {
      files[name] = readFileSync(path, "utf8");
    } catch {
      continue;
    }
  }
  return files;
}

// A harness may leave read-only directories behind (a package cache, for one); give the
// directories we own their write bit back and retry, never following symlinks.
function makeWritable(path: string): void {
  if (!lstatSync(path).isDirectory()) return;
  chmodSync(path, 0o700);
  for (const entry of readdirSync(path)) makeWritable(join(path, entry));
}

function removeTree(path: string): void {
  try {
    rmSync(path, { recursive: true, force: true });
  } catch {
    makeWritable(path);
    rmSync(path, { recursive: true, force: true });
  }
}

export function removeSandbox(root: string): void {
  removeTree(root);
}
