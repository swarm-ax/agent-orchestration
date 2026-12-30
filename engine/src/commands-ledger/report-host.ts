import { lstatSync, realpathSync } from "node:fs";
import { isIPv6 } from "node:net";
import { basename, dirname, join, resolve } from "node:path";

import { logAssets } from "../commands/ledger/log-assets.ts";
import { ROTATE_BYTES } from "../commands/ledger/store.ts";
import { readBounded } from "../commands/ops/files.ts";
import { pyNormpath } from "../commands/shared/paths.ts";
import { loadPolicy, preference, type PolicyFile, type YamlMap } from "../core/entry.ts";
import { strip } from "../core/yaml.ts";
import { pythonRegex } from "../parity/regex.ts";
import { checkoutRoot, gitAnswer } from "./checkout.ts";
import { deferNow, refuse, type LedgerEnv } from "./types.ts";

const OWNER_LANGUAGE = pythonRegex(String.raw`^[A-Za-z]{2,8}(?:-[A-Za-z0-9]{1,8})*\Z`);
const DECLARED_REPO = pythonRegex(String.raw`^[\w.-]+\Z`);
const SCP_PREFIX = pythonRegex(String.raw`^[^/\\]+?:(?![/\\])`);
/** `_suspicious_repo`: exact lowercase "unknown" is checked separately so "UNKNOWN" stays valid. */
const SUSPICIOUS = pythonRegex(
  String.raw`[/\\]|^\.|^t3-[a-f0-9]{6,}\Z|^wt(?:-|\Z)|-[a-f0-9]{8,}\Z`,
  "i",
);
const DEFAULT_LANGUAGE = "the owner's message language";

export type ReportContext = {
  repo: string | undefined;
  rotateAt: number;
  language: string;
  acks: boolean;
};

type CheckoutPolicy = { repoName?: string; language?: string; acks?: boolean };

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
    refuse(
      "restore access to the repository policy and rerun report",
      "error: cannot read the repository policy",
    );
  // Python `_project_options` drops invalid (None) policy fields and ignores unrelated errors.
  const rawRepo = policy.fields.get("Repo-name");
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
  const s = strip(raw);
  let end = s.length;
  while (end > 0 && (s[end - 1] === "/" || s[end - 1] === "\\")) end -= 1;
  const trimmed = s.slice(0, end);
  const normalized = pyNormpath(trimmed);
  const last = normalized.split(/[\\/]/).at(-1) ?? "";
  return last === "" ? "unknown" : last;
}

function validAuthority(authority: string): boolean {
  if (/[/?#@:]/u.test(authority.replace(/[@:#?]/gu, "").normalize("NFKC"))) return false;
  if (!authority.includes("[") && !authority.includes("]")) return true;
  if (!authority.includes("[") || !authority.includes("]")) return false;
  const host = authority.slice(authority.lastIndexOf("@") + 1);
  const bracketed = /^\[([^\]]+)\](?::.*)?$/su.exec(host)?.[1];
  if (bracketed === undefined) return false;
  return isIPv6(bracketed) || /^v[0-9a-fA-F]+\..+$/su.test(bracketed);
}

/** Git's origin is inspected for a path, without URL normalization or a network request. */
function urlOriginPath(raw: string): string {
  let start = 0;
  while (raw.charCodeAt(start) <= 0x20) start++;
  const url = raw
    .slice(start)
    .replace(/[\t\r\n]/gu, "")
    .replace(/^[A-Za-z][A-Za-z0-9+.-]*:/u, "");
  let path = url;
  if (url.startsWith("//")) {
    const rest = url.slice(2);
    const end = rest.search(/[/?#]/u);
    const authority = end === -1 ? rest : rest.slice(0, end);
    if (!validAuthority(authority)) return "";
    path = end === -1 ? "" : rest.slice(end);
  }
  return path.split(/[?#]/u, 1)[0] ?? "";
}

/** URL paths use percent escapes; malformed escapes are kept and invalid UTF-8 is replaced. */
function parseOriginPath(raw: string): string {
  const path = raw.includes("://") ? urlOriginPath(raw) : raw.replace(SCP_PREFIX, "");
  return path.replace(/(?:%[0-9a-fA-F]{2})+/gu, (escapes) =>
    Buffer.from(escapes.replaceAll("%", ""), "hex").toString("utf8"),
  );
}

function resolveCandidate(raw: string, alias: (name: string) => string): string | undefined {
  const key = repoKey(raw);
  const name = key.endsWith(".git") ? key.slice(0, -4) : key;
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

function ownerLanguage(assets: YamlMap, policyLang: string | undefined): string {
  const pref = preference(assets, "owner_language");
  if (typeof pref === "string" && OWNER_LANGUAGE.test(pref)) return pref;
  return policyLang ?? DEFAULT_LANGUAGE;
}

function reportAcks(assets: YamlMap, policyAcks: boolean | undefined): boolean {
  if (policyAcks !== undefined) return policyAcks;
  const opt = preference(assets, "report_acks");
  return typeof opt === "boolean" ? opt : false;
}

/** Resolve repository, rotation limit and reporting preferences for a run without assets. */
export function defaultReportContext(env: LedgerEnv): ReportContext {
  const cwd = checkoutRoot(env) ?? env.cwd;
  const policy = readCheckoutPolicy(cwd);
  return {
    repo: resolveReportRepo(env, cwd, policy.repoName, (name) => name),
    rotateAt: ROTATE_BYTES,
    language: policy.language ?? DEFAULT_LANGUAGE,
    acks: policy.acks ?? false,
  };
}

/** Resolve a configured checkout with the same policy and alias readers as `log`. */
export function configuredReportContext(
  env: LedgerEnv & { env: NonNullable<LedgerEnv["env"]> },
): ReportContext {
  const caller = env.env;
  const { assets, repoKey: alias, rotateAt } = logAssets(env.cwd, env.assetsPath, caller, true);
  if (assets.has("harnesses")) deferNow("harness overlays");
  const cwd = checkoutRoot(env) ?? env.cwd;
  const policy = readCheckoutPolicy(cwd);
  return {
    repo: resolveReportRepo(env, cwd, policy.repoName, alias),
    rotateAt,
    language: ownerLanguage(assets, policy.language),
    acks: reportAcks(assets, policy.acks),
  };
}
