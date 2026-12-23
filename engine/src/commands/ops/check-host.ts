// What `check` reads from the host; anything that would print a note stays in Python.
import { existsSync, realpathSync, statSync } from "node:fs";
import { resolve } from "node:path";

import { loadPolicy, runGit } from "../../core/entry.ts";
import { spawnTextExec } from "../../core/git-text.ts";
import type { YamlValue } from "../../core/yaml.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { deferNow } from "../selection/types.ts";
import { fromCwd, readIfPresent } from "./files.ts";
import type { OpsContext } from "./result.ts";

const MAX = 1 << 20;
const str = (value: unknown): string => (typeof value === "string" ? value : "");
const odd = pythonRegex(String.raw`(^|[\s";,])\./|/\./|/\.($|[\s";,])|//|\[|!`);
const codexTier = pythonRegex(
  String.raw`^\s*service_tier\s*=\s*"(default|standard|flex|auto)"\s*$`,
);
const claudeOff = pythonRegex(String.raw`"fastMode"\s*:\s*false`);
const ghVersion = pythonRegex(String.raw`gh version (\d+)\.(\d+)`);

export function plainRuntime(env: OpsContext["env"]): boolean {
  return ["", "python"].includes(env.AO_ENGINE ?? "") && (env.AO_NATIVE ?? "") === "";
}

const JSON_KEYS: Record<string, string> = {
  Retro:
    "advise_on_land advise_on_item_done gate_manual_clear_ratio gate_min_resolved " +
    "max_groups_per_day min_gap_hours bypass_severity reservation_hours",
  Priority: "enabled default_reach skill_reach thresholds",
  "Review-options":
    "max_rounds stop_on_regression post_cap_fix_review round_counting on_cap " +
    "block_followups_before_cap reviewer_runs_ci_suites followup_target changelog_fragment_dir " +
    "max_self_passes cross_family_high_risk allow_authorized_exception",
};

function knownKeys(key: string, value: string): boolean {
  if (key === "Retro lanes" || !value.startsWith("{")) return true;
  const allowed = JSON_KEYS[key]?.split(" ") ?? [];
  try {
    return Object.keys(JSON.parse(value) as object).every((name) => allowed.includes(name));
  } catch {
    return false;
  }
}

function checkoutRoot(ctx: OpsContext): string {
  const git = runGit(spawnTextExec, ["rev-parse", "--show-toplevel"], {
    cwd: ctx.cwd,
    env: ctx.env,
  });
  const top = git.code === 0 ? git.stdout.trim() : "";
  const found = top === "" ? undefined : statSync(top, { throwIfNoEntry: false });
  return found?.isDirectory() === true ? top : ctx.cwd;
}

export function plainPolicy(ctx: OpsContext): boolean {
  const root = checkoutRoot(ctx);
  const policy = loadPolicy(root, (file) => {
    const found = readIfPresent(`${root}/${file}`, MAX);
    return found === undefined ? undefined : Buffer.from(found);
  });
  if (policy.errors.length > 0 || policy.invalidFields.size > 0) return false;
  if (policy.fields.has("Skill-version")) return false;
  if (str(policy.fields.get("High risk")).includes("auto-activating")) return false;
  const globs = ["High risk", "Review-skip", "Prod", "Retro lanes"];
  return (
    !globs.some((key) => odd.test(policy.fields.get(key) ?? "")) &&
    [...policy.fields].every(([key, value]) => knownKeys(key, value))
  );
}

function homePath(ctx: OpsContext, path: string): string {
  if (!path.startsWith("~")) return fromCwd(ctx.cwd, path);
  if ((path !== "~" && !path.startsWith("~/")) || ctx.env.HOME === undefined)
    deferNow("home directory needs Python");
  return `${ctx.env.HOME}${path.slice(1)}`;
}

const ACCOUNTS = {
  claude: ["config_dir", "CLAUDE_CONFIG_DIR", "~/.claude", "settings.json"],
  codex: ["codex_home", "CODEX_HOME", "~/.codex", "config.toml"],
} as const;

function envHome(ctx: OpsContext, variable: string, home: string): string {
  const own = ctx.env[variable] ?? "";
  return own === "" ? home : own;
}

function standardTier(kind: string, path: string): boolean {
  const found = readIfPresent(path, MAX);
  if (found === undefined) return true;
  if (kind === "codex")
    return found
      .split("\n")
      .filter((row) => row.includes("service_tier") || row.includes("\\u"))
      .every((row) => codexTier.test(row));
  return !found.includes("fastMode") || claudeOff.test(found);
}

export function plainAccounts(ctx: OpsContext, providers: YamlValue): boolean {
  const seen: string[] = [];
  const files = new Map<string, string>();
  for (const [kind, [, variable, home, file]] of Object.entries(ACCOUNTS))
    files.set(`${homePath(ctx, envHome(ctx, variable, home))}/${file}`, kind);
  for (const provider of Array.isArray(providers) ? providers : []) {
    if (!(provider instanceof Map)) return false;
    const probe = provider.get("probe");
    const id = str(provider.get("id"));
    // Python infers a probe from these IDs; only an explicit one is compared here.
    if (!(probe instanceof Map)) {
      if (["claude", "codex", "antigravity"].includes(id.toLowerCase())) return false;
      continue;
    }
    if (provider.get("policy") === "avoid") continue;
    const kind = str(probe.get("kind"));
    let account = kind;
    if (kind === "claude" || kind === "codex") {
      const [key, variable, home, file] = ACCOUNTS[kind];
      const own = probe.get(key);
      const path = homePath(ctx, typeof own === "string" ? own : envHome(ctx, variable, home));
      files.set(`${path}/${file}`, kind);
      account = `${kind}:${existsSync(path) ? realpathSync(path) : resolve(path)}`;
    }
    if (seen.includes(account)) return false;
    seen.push(account);
  }
  return [...files].every(([path, kind]) => standardTier(kind, path));
}

type Lock = { skills?: Record<string, { updatedAt?: string; installedAt?: string }> } | null;
const STAMP = pythonRegex(String.raw`^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d{1,6})?(Z|\+00:00)\Z`);

export function recentInstall(ctx: OpsContext, lockfile: string | undefined, now: number): boolean {
  const paths =
    lockfile === undefined
      ? [homePath(ctx, "~/.agents/.skill-lock.json"), `${ctx.cwd}/skills-lock.json`]
      : [fromCwd(ctx.cwd, lockfile)];
  return paths.every((path) => {
    if (!existsSync(path)) return true;
    try {
      const lock = JSON.parse(readIfPresent(path, MAX) ?? "") as Lock;
      const skill = lock?.skills?.["agent-orchestration"];
      const stamp = str(skill?.updatedAt ?? skill?.installedAt);
      return skill === undefined || (STAMP.test(stamp) && now - Date.parse(stamp) <= 604_800_000);
    } catch {
      return false;
    }
  });
}

export function currentGh(ctx: OpsContext): boolean {
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(ctx.env)) if (value !== undefined) env[name] = value;
  const outcome = spawnTextExec({
    file: "gh",
    args: ["--version"],
    cwd: ctx.cwd,
    env,
    timeoutMs: 2000,
    input: new Uint8Array(0),
  });
  if (outcome.kind !== "exit") return true;
  const found = ghVersion.exec(Buffer.from(outcome.stdout).toString("utf8"));
  return found === null || Number(found[1]) * 1000 + Number(found[2]) >= 2048;
}
