import { existsSync, lstatSync, realpathSync } from "node:fs";
import { basename, dirname, join } from "node:path";

import {
  gitEnv,
  loadPolicy,
  runGit,
  spawnTextExec,
  type YamlMap,
  type YamlValue,
} from "../../core/entry.ts";
import { inferProbe, providerQuirk, UNPROVEN } from "../../host/quirks.ts";
import { pythonRegex } from "../../parity/regex.ts";
import {
  activationNotice,
  compatibilityWarnings,
  contextPolicyFields,
  globDiagnostics,
  globLines,
  policyRisk,
  settledText,
} from "../selection/policy-diagnostics.ts";
import { deferNow } from "../selection/types.ts";
import { codexDefault } from "./check-codex-config.ts";
import {
  capped,
  standardTier,
  tierPool,
  tierReport,
  tierView,
  type DefaultTier,
} from "./check-tier-report.ts";
import { fromCwd, readIfPresent, type OpsContext } from "./files.ts";

const MAX = 1 << 20;
const set = (value: string | undefined) => (value === "" ? undefined : value);
const str = (value: unknown): string => (typeof value === "string" ? value : "");
// The only shapes `check` answers for in a value Python reads globs from (`_path_glob_errors`).
const printable = pythonRegex(String.raw`^[\t -~]*\Z`);
const segment = pythonRegex(String.raw`^[A-Za-z0-9_*?.@+-]+\Z`);
const phrase = pythonRegex(String.raw`^class: *[A-Za-z0-9_ -]+\Z`);
const source = pythonRegex(String.raw`^source: *(.*)\Z`);
const skip = pythonRegex(String.raw`^[A-Za-z0-9_./ -]+->(.*)\Z`);
const unbracketed = pythonRegex(String.raw`^[^\[]*\Z`);
const ghVersion = pythonRegex(String.raw`gh version (\d+)\.(\d+)(?:\.(\d+))?[^\s]*`);

function fields(value: unknown): Record<string, unknown> | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  return value as Record<string, unknown>;
}

function parsed(text: string): Record<string, unknown> | undefined {
  try {
    return fields(JSON.parse(text));
  } catch {
    return undefined;
  }
}

const JSON_KEYS: Record<string, string> = {
  Retro:
    "advise_on_land advise_on_item_done gate_manual_clear_ratio gate_min_resolved " +
    "max_groups_per_day min_gap_hours bypass_severity reservation_hours cap_exempt_severity",
  Priority: "enabled default_reach skill_reach",
  "Review-options":
    "max_rounds stop_on_regression post_cap_fix_review round_counting on_cap " +
    "block_followups_before_cap reviewer_runs_ci_suites followup_target changelog_fragment_dir " +
    "max_self_passes cross_family_high_risk allow_authorized_exception",
};

function knownKeys(key: string, value: string): boolean {
  if (key === "Retro lanes" || !value.startsWith("{")) return true;
  const allowed = JSON_KEYS[key]?.split(" ") ?? [];
  const object = parsed(value);
  return (
    object !== undefined &&
    Object.entries(object).every(
      ([name, item]) => allowed.includes(name) && (typeof item !== "object" || item === null),
    )
  );
}

/** A normalized repo-relative glob: plain segments, no `.` or `..`, at most a trailing `/`. */
function plainGlob(glob: string): boolean {
  const parts = glob.split("/");
  if (parts.length > 1 && parts.at(-1) === "") parts.pop();
  return parts.every((part) => segment.test(part) && part !== "." && part !== "..");
}

// Python drops empty items; the plain shapes hold no bracket or tick that would guard a `;`.
const every = (value: string | undefined, item: (text: string) => boolean): boolean =>
  (value ?? "")
    .split(";")
    .map((text) => text.trim())
    .every((text) => text === "" || item(text));

/** Retro lanes keys are globs (`default` is one too); what `JSON.parse` refuses may still be read by Python. */
function plainLanes(lanes: string | undefined): boolean {
  const map = parsed(lanes ?? "{}");
  return map !== undefined && Object.keys(map).every(plainGlob);
}

function plainGlobs(declared: ReadonlyMap<string, string>): boolean {
  const [risk, skipped, prod] = ["High risk", "Review-skip", "Prod"].map((key) =>
    declared.get(key),
  );
  return (
    [risk, skipped, prod].every((value) => printable.test(value ?? "")) &&
    every(risk, (text) => {
      const path = source.exec(text)?.[1] ?? text;
      return phrase.test(text) || plainGlob(path);
    }) &&
    every(skipped, (text) => plainGlob(skip.exec(text)?.[1]?.trim() ?? "")) &&
    // Python only looks for a negated class in Prod.
    unbracketed.test(prod ?? "") &&
    plainLanes(declared.get("Retro lanes"))
  );
}

function checkoutRoot(ctx: OpsContext): string {
  const git = runGit(spawnTextExec, ["rev-parse", "--show-toplevel"], ctx);
  return git.code === 0 && existsSync(git.stdout.trim()) ? git.stdout.trim() : ctx.cwd;
}

type Report = { warnings: string[]; repairs: string[]; cap?: Record<"root" | "source", string> };

/** What `check` prints of the checkout's policy; `repairs` end it, `cap` has a wrong Retro option. */
export function checkPolicy(
  ctx: OpsContext,
  assets: YamlMap,
  full: boolean,
  tiers: boolean,
): Report {
  const root = checkoutRoot(ctx);
  const texts: string[] = [];
  const policy = loadPolicy(root, (file) => {
    const found = readIfPresent(`${root}/${file}`, MAX);
    if (found !== undefined) texts.push(found);
    return found === undefined ? undefined : Buffer.from(found);
  });
  if (
    policy.errors.length > 0 ||
    policy.invalidFields.size > 0 ||
    policy.fields.has("Skill-version") ||
    str(policy.fields.get("High risk")).includes("auto-activating") ||
    !plainGlobs(policy.fields) ||
    ![...policy.fields].every(([key, value]) => knownKeys(key, value)) ||
    policy.fields.get("Retro")?.includes("cap_exempt_severity") === true
  )
    settledText(texts);
  else return { warnings: [], repairs: [] };
  const at = policy.source ?? "AGENTS.md";
  const { unknown, review } = contextPolicyFields(policy, root);
  const risk = policyRisk(policy.fields.get("High risk") ?? "", root, at, false);
  const { issues, repairs } = globDiagnostics(policy.fields, at);
  if (tiers && issues.length > 0) deferNow("service tier changes before policy repairs");
  const fix = `repair policy globs in ${at}: list allowed characters instead of negated classes and use normalized repo-relative paths, then rerun check`;
  return {
    warnings: [
      ...compatibilityWarnings(root, policy, unknown, ctx.env.HOME),
      ...(risk.automatic ? activationNotice(assets, review, { ...ctx, assetsPath: "" }) : []),
    ],
    ...(policy.invalidFields.has("Retro.cap_exempt_severity") && { cap: { root, source: at } }),
    repairs:
      issues.length === 0
        ? []
        : [...globLines({ issues, repairs }, (items) => capped(items, full)), `action: ${fix}`],
  };
}

function expanded(ctx: OpsContext, path: string): string {
  if (!path.startsWith("~")) return fromCwd(ctx.cwd, path);
  if ((path !== "~" && !path.startsWith("~/")) || (ctx.env.HOME ?? "") === "")
    deferNow("home directory needs Python");
  return `${ctx.env.HOME}${path.slice(1)}`;
}

/**
 * The path without empty and `.` parts, as Python's `realpath` and `abspath` read it. They disagree
 * on `..` after a link, so that is Python's.
 */
function homePath(ctx: OpsContext, path: string): string {
  const full = expanded(ctx, path);
  const parts = full.split("/").filter((part) => part !== "" && part !== ".");
  if (parts.includes("..")) deferNow("a `..` in a home path needs Python");
  return `${full.startsWith("/") ? "/" : ""}${parts.join("/")}`;
}

const ACCOUNTS = {
  claude: ["config_dir", "CLAUDE_CONFIG_DIR", "~/.claude", "settings.json"],
  codex: ["codex_home", "CODEX_HOME", "~/.codex", "config.toml"],
} as const;

/** `os.path.realpath`: a missing tail keeps its spelling under the resolved parent. */
function realPath(path: string): string {
  if (existsSync(path)) return realpathSync(path);
  if (lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink() === true)
    deferNow("a dangling account link needs Python");
  const parent = dirname(path);
  return parent === path ? path : join(realPath(parent), basename(path));
}

type Account = { path: string; provider: string; pool: YamlMap | undefined };

function accountFiles(
  ctx: OpsContext,
  providers: YamlValue[],
): { claude: Account[]; codex: Account[] } | null {
  const seen = new Set<string>();
  const claude: Account[] = [];
  const codex: Account[] = [];
  for (const provider of providers) {
    if (!(provider instanceof Map)) return null;
    const id = str(provider.get("id"));
    const probe = inferProbe(provider, id);
    if (probe === UNPROVEN) return null;
    if (!(probe instanceof Map)) continue;
    const kind = str(probe.get("kind"));
    let found = kind;
    if (kind === "antigravity") {
      const own = probe.get("home");
      found = `${kind}:${realPath(homePath(ctx, typeof own === "string" ? own : "~"))}`;
    } else if (kind === "claude" || kind === "codex") {
      const [key, variable, home, file] = ACCOUNTS[kind];
      const own = set(str(probe.get(key)));
      const path = homePath(ctx, own ?? set(ctx.env[variable]) ?? home);
      const accounts = kind === "claude" ? claude : codex;
      accounts.push({ path: join(path, file), provider: id, pool: provider });
      found = `${kind}:${realPath(path)}`;
    }
    if (seen.has(found)) return null;
    seen.add(found);
  }
  return { claude, codex };
}

function accountDefaults(
  ctx: OpsContext,
  view: ReturnType<typeof tierView>,
  catalog: YamlMap,
): DefaultTier[] | null {
  const providers = view.assets.get("providers");
  const pools = Array.isArray(providers) ? providers : [];
  const files = accountFiles(ctx, pools);
  if (files === null) return null;
  const { claude, codex } = files;
  for (const kind of ["codex", "claude"] as const) {
    const accounts = files[kind];
    if (accounts.length > 0) continue;
    const [, variable, fallback, file] = ACCOUNTS[kind];
    const home = homePath(ctx, set(ctx.env[variable]) ?? fallback);
    const path = join(home, file);
    if (!existsSync(path)) continue;
    accounts.push({
      path,
      provider: kind,
      pool: tierPool(view, kind),
    });
  }
  const defaults: DefaultTier[] = [];
  for (const { path, provider, pool } of codex) {
    const setting = codexDefault(path, provider, pool, catalog);
    if (setting === null) return null;
    if (setting !== undefined) defaults.push(setting);
  }
  for (const account of claude) {
    const setting = claudeDefault(account, catalog);
    if (setting === null) return null;
    if (setting !== undefined) defaults.push(setting);
  }
  return defaults;
}

function claudeDefault(
  { path, provider, pool }: Account,
  catalog: YamlMap,
): DefaultTier | null | undefined {
  const found = readIfPresent(path, MAX);
  if (found === undefined) return undefined;
  const settings = parsed(found);
  if (settings === undefined) return null;
  if (settings.fastMode !== true) return undefined;
  const names = providerQuirk(
    catalog,
    pool,
    provider,
    str(pool?.get("id")) || provider,
    "standard_service_tiers",
    "claude",
  );
  if (names === UNPROVEN) return null;
  return standardTier("fast", names)
    ? undefined
    : { provider, path, profile: undefined, tier: "fast", claude: true };
}

export function accountTierReport(
  ctx: OpsContext,
  assetsPath: string,
  assets: YamlMap,
  catalog: YamlMap,
  now: number,
  full: boolean,
): ReturnType<typeof tierReport> {
  const view = tierView({ cwd: ctx.cwd, assetsPath, env: ctx.env }, assets);
  const defaults = accountDefaults(ctx, view, catalog);
  return defaults === null ? undefined : tierReport(defaults, view, now, full);
}

const STAMP = pythonRegex(String.raw`^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d{1,6})?(Z|\+00:00)\Z`);

/** `check_install_staleness`. */
export function staleInstalls(
  ctx: OpsContext,
  lockfile: string | undefined,
  now: number,
): string[] {
  const paths =
    lockfile === undefined
      ? [homePath(ctx, "~/.agents/.skill-lock.json"), `${ctx.cwd}/skills-lock.json`]
      : [fromCwd(ctx.cwd, lockfile)];
  const notes: string[] = [];
  for (const [index, path] of paths.entries()) {
    if (!existsSync(path)) continue;
    const lock = parsed(readIfPresent(path, MAX) ?? "");
    const skills = lock === undefined ? undefined : fields(lock.skills ?? {});
    if (skills === undefined) return deferNow("host report");
    const record = skills["agent-orchestration"];
    if (record === undefined) continue;
    const skill = fields(record);
    const stamp = str(skill?.updatedAt ?? skill?.installedAt);
    const at = STAMP.test(stamp) ? Date.parse(stamp) : Number.NaN;
    if (Number.isNaN(at) || new Date(at).toISOString().slice(0, 19) !== stamp.slice(0, 19))
      deferNow("host report");
    if (now - at <= 604_800_000) continue;
    const [scope, flag] = index === 0 ? ["global", "-g"] : ["project", "-p"];
    notes.push(
      `[note] installed agent-orchestration (${scope}) last updated ${stamp.slice(0, 10)} (>7d ago); run: npx skills check ${flag} && npx skills update agent-orchestration ${flag}`,
    );
  }
  return notes;
}

export function ghWarning(ctx: OpsContext): string[] {
  const outcome = spawnTextExec({
    file: "gh",
    args: ["--version"],
    cwd: ctx.cwd,
    env: gitEnv(ctx.env),
    timeoutMs: 2000,
    input: new Uint8Array(0),
  });
  if (outcome.kind !== "exit") return [];
  const found = ghVersion.exec(Buffer.from(outcome.stdout).toString("utf8"));
  if (found === null) return [];
  const [major, minor] = [Number(found[1]), Number(found[2])];
  if (!(major < 2 || (major === 2 && minor < 48))) return [];
  const version = found[0].slice("gh version ".length);
  return [
    `warning: gh ${version} is older than required 2.48 (needed for gh api --paginate --slurp); upgrade GitHub CLI (gh) to >= 2.48`,
  ];
}
