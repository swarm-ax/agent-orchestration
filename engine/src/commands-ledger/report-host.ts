import { lstatSync, realpathSync } from "node:fs";
import { basename, dirname, join, posix, resolve } from "node:path";

import { logAssets, type LogAssets } from "../commands/ledger/log-assets.ts";
import { ROTATE_BYTES } from "../commands/ledger/store.ts";
import { readBounded } from "../commands/ops/files.ts";
import { loadPolicy, preference, type PolicyFile, type YamlMap } from "../core/entry.ts";
import { effectivePreferences } from "../host/assets.ts";
import { pythonRegex } from "../parity/regex.ts";
import { checkoutRoot, gitAnswer } from "./checkout.ts";
import { rejectInput, type LedgerEnv } from "./report-refusal.ts";

const OWNER_LANGUAGE = pythonRegex(String.raw`^[A-Za-z]{2,8}(?:-[A-Za-z0-9]{1,8})*\Z`);
const DECLARED_REPO = pythonRegex(String.raw`^[A-Za-z0-9_.-]+\Z`);
const SCP_PREFIX = pythonRegex(String.raw`^[^/\\]+?:(?![/\\])`);
/** `_suspicious_repo`: exact lowercase "unknown" is checked separately so "UNKNOWN" stays valid. */
const SUSPICIOUS = pythonRegex(
  String.raw`[/\\]|^\.|^t3-[a-f0-9]{6,}\Z|^wt(?:-|\Z)|-[a-f0-9]{8,}\Z`,
  "i",
);
export const validLanguage = (tag: string): boolean => OWNER_LANGUAGE.test(tag);
const DEFAULT_LANGUAGE = "the owner's message language";

export type ReportContext = {
  repo: string | undefined;
  rotateAt: number;
  language: string;
  acks: boolean;
};

type CheckoutPolicy = { repoName?: string; language?: string; acks?: boolean };

function isAscii(text: string): boolean {
  for (let i = 0; i < text.length; i += 1) if (text.charCodeAt(i) > 0x7f) return false;
  return true;
}

function readCheckoutPolicy(root: string): CheckoutPolicy {
  const read = (file: PolicyFile): Uint8Array | undefined => {
    const path = join(root, file);
    if (lstatSync(path, { throwIfNoEntry: false }) === undefined) return undefined;
    const body = readBounded(path, 1024 * 1024);
    if (typeof body === "string" || body.length > 1024 * 1024) throw new Error("unreadable policy");
    return body;
  };
  const policy = loadPolicy(root, read);
  if (!policy.found) return {};
  if (policy.errors.some((error) => error.startsWith("cannot read ")))
    rejectInput("repository policy needs Python");
  // Python `_project_options` drops invalid (None) policy fields and ignores unrelated errors.
  const rawRepo = policy.fields.get("Repo-name");
  if (rawRepo !== undefined && !isAscii(rawRepo)) rejectInput("non-ASCII Repo-name needs Python");
  const rawLang = policy.fields.get("Owner-language");
  const rawAcks = policy.fields.get("Report-acks");
  return {
    ...(rawRepo !== undefined && DECLARED_REPO.test(rawRepo) && rawRepo !== "." && rawRepo !== ".."
      ? { repoName: rawRepo }
      : {}),
    ...(rawLang !== undefined && OWNER_LANGUAGE.test(rawLang) ? { language: rawLang } : {}),
    ...(rawAcks === "true" || rawAcks === "false" ? { acks: rawAcks === "true" } : {}),
  };
}

/** Python `_repo_key` on POSIX paths: normpath, last path segment, default "unknown". */
function repoKey(raw: string): string {
  const s = raw.trim();
  let end = s.length;
  while (end > 0 && (s[end - 1] === "/" || s[end - 1] === "\\")) end -= 1;
  const trimmed = s.slice(0, end);
  if (trimmed.includes("\\")) rejectInput("backslash repository path needs Python");
  const normalized = posix.normalize(trimmed);
  const last = normalized.split("/").at(-1) ?? "";
  return last === "" ? "unknown" : last;
}

function hasControlChar(text: string): boolean {
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

function hasDotSegment(path: string): boolean {
  return path.split("/").some((segment) => segment === "." || segment === "..");
}

function checkUrlAuthority(scheme: string, rest: string): string {
  if (scheme === "file") {
    if (!rest.startsWith("/") || rest.startsWith("//")) rejectInput("remote origin needs Python");
    const drive = rest.charCodeAt(1);
    if (
      (rest[2] === ":" || rest[2] === "|") &&
      ((drive >= 65 && drive <= 90) || (drive >= 97 && drive <= 122))
    )
      rejectInput("remote origin needs Python");
  } else if (rest.startsWith("/")) {
    rejectInput("remote origin needs Python");
  }
  const stops = [rest.indexOf("/"), rest.indexOf("?"), rest.indexOf("#")].filter((i) => i >= 0);
  const stop = stops.length > 0 ? Math.min(...stops) : -1;
  const authority = stop >= 0 ? rest.slice(0, stop) : rest;
  if (authority.includes("[") || authority.includes("]"))
    rejectInput("IPv6 remote origin needs Python");
  return stop >= 0 && rest[stop] === "/" ? rest.slice(stop) : "";
}

function urlOriginPath(raw: string, schemeAt: number): string {
  const lower = raw.toLowerCase();
  if (raw.includes("\\") || lower.includes("%2f") || lower.includes("%2e") || lower.includes("%5c"))
    rejectInput("remote origin needs Python");
  const afterAuth = checkUrlAuthority(
    raw.slice(0, schemeAt).toLowerCase(),
    raw.slice(schemeAt + 3),
  );
  const queryStops = [afterAuth.indexOf("?"), afterAuth.indexOf("#")].filter((i) => i >= 0);
  const rawPath = queryStops.length > 0 ? afterAuth.slice(0, Math.min(...queryStops)) : afterAuth;
  if (rawPath.includes("//") || hasDotSegment(rawPath)) rejectInput("remote origin needs Python");
  let path: string;
  try {
    path = new URL(raw).pathname;
  } catch {
    rejectInput("remote origin needs Python");
  }
  if (path.includes("//") || hasDotSegment(path)) rejectInput("remote origin needs Python");
  return path;
}

/** Python `_log_repo` remote origin path extraction (`urlsplit.path` or scp-like strip). */
function parseOriginPath(raw: string): string {
  if (!isAscii(raw)) rejectInput("non-ASCII remote origin needs Python");
  if (hasControlChar(raw)) rejectInput("remote origin needs Python");
  const schemeAt = raw.indexOf("://");
  const path = schemeAt >= 0 ? urlOriginPath(raw, schemeAt) : raw.replace(SCP_PREFIX, "");
  if (!path.includes("%")) return path;
  let decoded: string;
  try {
    decoded = decodeURIComponent(path);
  } catch {
    rejectInput("remote origin escape needs Python");
  }
  if (!isAscii(decoded)) rejectInput("non-ASCII remote origin needs Python");
  if (schemeAt >= 0 && hasDotSegment(decoded)) rejectInput("remote origin needs Python");
  return decoded;
}

function resolveCandidate(raw: string, alias: (name: string) => string): string | undefined {
  const key = repoKey(raw);
  const name = key.endsWith(".git") ? key.slice(0, -4) : key;
  if (!isAscii(name)) rejectInput("non-ASCII repository name needs Python");
  const mapped = alias(name);
  const suspicious = name === "" || name === "unknown" || SUSPICIOUS.test(name);
  return mapped !== name || !suspicious ? mapped : undefined;
}

/** `_log_repo` without `--repo`: policy Repo-name, origin URL, git common dir, then directory name. */
function resolveReportRepo(
  env: LedgerEnv,
  cwd: string,
  policyRepoName: string | undefined,
  alias: (name: string) => string,
): string | undefined {
  if (policyRepoName !== undefined) return alias(policyRepoName);
  const url = gitAnswer(env, cwd, ["config", "--get", "remote.origin.url"]);
  if (url !== undefined) {
    const fromOrigin = resolveCandidate(parseOriginPath(url), alias);
    if (fromOrigin !== undefined) return fromOrigin;
  }
  const common = gitAnswer(env, cwd, ["rev-parse", "--git-common-dir"]);
  let path = cwd;
  if (common !== undefined && common !== "") {
    const joined = resolve(cwd, common);
    try {
      path = realpathSync.native(joined);
    } catch {
      path = joined;
    }
    if (basename(path).startsWith(".")) path = dirname(path);
  }
  return resolveCandidate(path, alias);
}

function ownerLanguage(assets: YamlMap, fallback: string): string {
  const pref = preference(assets, "owner_language");
  if (typeof pref === "string" && OWNER_LANGUAGE.test(pref)) return pref;
  return fallback;
}

function reportAcks(assets: YamlMap, policyAcks: boolean | undefined): boolean {
  if (policyAcks !== undefined) return policyAcks;
  const opt = preference(assets, "report_acks");
  return typeof opt === "boolean" ? opt : false;
}

/** Resolve repository, rotation limit and reporting preferences for a run without assets. */
export function defaultReportContext(env: LedgerEnv, conversation: string): ReportContext {
  const cwd = checkoutRoot(env) ?? env.cwd;
  const policy = readCheckoutPolicy(cwd);
  return {
    repo: resolveReportRepo(env, cwd, policy.repoName, (name) => name),
    rotateAt: ROTATE_BYTES,
    language: policy.language ?? (conversation || DEFAULT_LANGUAGE),
    acks: policy.acks ?? false,
  };
}

export function configuredLedgerAssets(
  env: LedgerEnv,
  caller: NonNullable<LedgerEnv["env"]>,
): LogAssets {
  const stored = logAssets(env.cwd, env.assetsPath, caller, true);
  return { ...stored, assets: effectivePreferences(stored.assets, { ...env, env: caller }) };
}

/** Resolve a configured checkout with the same policy and alias readers as `log`. */
export function configuredReportContext(env: LedgerEnv, conversation: string): ReportContext {
  const caller = env.env ?? rejectInput("the caller's environment is unknown");
  const { assets, repoKey: alias, rotateAt } = configuredLedgerAssets(env, caller);
  const cwd = checkoutRoot(env) ?? env.cwd;
  const policy = readCheckoutPolicy(cwd);
  return {
    repo: resolveReportRepo(env, cwd, policy.repoName, alias),
    rotateAt,
    language: ownerLanguage(assets, policy.language ?? (conversation || DEFAULT_LANGUAGE)),
    acks: reportAcks(assets, policy.acks),
  };
}
