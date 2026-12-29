import { realpathSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";

import { landingRemoteRepo } from "../commands/landing/forge/remotes.ts";
import { logAssets } from "../commands/ledger/log-assets.ts";
import { ROTATE_BYTES } from "../commands/ledger/store.ts";
import { readIfPresent } from "../commands/ops/files.ts";
import { loadPolicy, preference, type PolicyFile, type YamlMap } from "../core/entry.ts";
import { pythonRegex } from "../parity/regex.ts";
import { checkoutRoot, gitAnswer } from "./checkout.ts";
import { deferNow, type LedgerEnv } from "./types.ts";

const OWNER_LANGUAGE = pythonRegex(String.raw`^[A-Za-z]{2,8}(?:-[A-Za-z0-9]{1,8})*\Z`);
const REPO = pythonRegex(String.raw`^[A-Za-z0-9][A-Za-z0-9._-]{0,79}\Z`);
/** `_suspicious_repo`: a directory name of a disposable checkout, not a repository. */
const SUSPICIOUS = pythonRegex(
  String.raw`^unknown\Z|^\.|^t3-[a-f0-9]{6,}\Z|^wt(?:-|\Z)|-[a-f0-9]{8,}\Z`,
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
    const body = readIfPresent(join(root, file), 1024 * 1024);
    return body === undefined ? undefined : Buffer.from(body);
  };
  const policy = loadPolicy(root, read);
  if (!policy.found) return {};
  // Python `_project_options` drops invalid (None) policy fields and ignores unrelated errors.
  const rawRepo = policy.fields.get("Repo-name");
  const rawLang = policy.fields.get("Owner-language");
  const rawAcks = policy.fields.get("Report-acks");
  return {
    ...(rawRepo !== undefined && REPO.test(rawRepo) && rawRepo !== "." && rawRepo !== ".."
      ? { repoName: rawRepo }
      : {}),
    ...(rawLang !== undefined && OWNER_LANGUAGE.test(rawLang) ? { language: rawLang } : {}),
    ...(rawAcks === "true" || rawAcks === "false" ? { acks: rawAcks === "true" } : {}),
  };
}

function repoKey(raw: string): string {
  const last = raw.split("/").filter(Boolean).at(-1) ?? "";
  return last.endsWith(".git") ? last.slice(0, -4) : last;
}

function resolveCandidate(raw: string, alias: (name: string) => string): string | undefined {
  const name = repoKey(raw);
  if (name === "" || !REPO.test(name)) return undefined;
  const mapped = alias(name);
  return mapped !== name || !SUSPICIOUS.test(name) ? mapped : undefined;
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
    const identity = url.includes("%") || url.includes("/.") ? null : landingRemoteRepo(url);
    const fromOrigin = identity === null ? undefined : resolveCandidate(identity, alias);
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
export function configuredReportContext(env: LedgerEnv): ReportContext {
  const caller = env.env ?? deferNow("the caller's environment is unknown");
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
