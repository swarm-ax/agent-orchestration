import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  realpathSync,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";

import { logAssets } from "../commands/ledger/log-assets.ts";
import { ROTATE_BYTES } from "../commands/ledger/store.ts";
import { isAbsent } from "../commands/shared/sandbox.ts";
import { loadPolicy, preference, type PolicyFile, type YamlMap } from "../core/entry.ts";
import { pythonRegex } from "../parity/regex.ts";
import { checkoutRoot, gitAnswer, selectedReportDirectory } from "./checkout.ts";
import { reportOriginPath, reportRepoKey } from "./report-origin.ts";
import { deferNow, refuse, type LedgerEnv } from "./types.ts";

const OWNER_LANGUAGE = pythonRegex(String.raw`^[A-Za-z]{2,8}(?:-[A-Za-z0-9]{1,8})*\Z`);
const DECLARED_REPO = pythonRegex(String.raw`^[\w.-]+\Z`);
/** `_suspicious_repo`: exact lowercase "unknown" is checked separately so "UNKNOWN" stays valid. */
const SUSPICIOUS = pythonRegex(
  String.raw`[/\\]|^\.|^t3-[a-f0-9]{6,}\Z|^wt(?:-|\Z)|-[a-f0-9]{8,}\Z`,
  "i",
);
const DEFAULT_LANGUAGE = "the owner's message language";

export type ReportContext = {
  repo: string | undefined;
  rotateAt: number;
  language: string | undefined;
  acks: boolean;
  assets: YamlMap;
  boardPolicy: boolean;
};

type CheckoutPolicy = {
  repoName?: string;
  language?: string;
  acks?: boolean;
  boardPolicy?: boolean;
};

function readCheckoutPolicy(root: string, explicit: boolean): CheckoutPolicy | undefined {
  const read = (file: PolicyFile): Uint8Array | undefined => {
    const path = join(root, file);
    if (lstatSync(path, { throwIfNoEntry: false }) === undefined) return undefined;
    const fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
    try {
      const info = fstatSync(fd);
      if (!info.isFile() || (info.mode & 0o444) === 0) throw new Error("unreadable policy");
      return readFileSync(fd);
    } finally {
      closeSync(fd);
    }
  };
  const policy = loadPolicy(root, read);
  if (!policy.found) return undefined;
  if (policy.errors.some((error) => error.startsWith("cannot read "))) {
    if (explicit) deferNow("reporting checkout policy read error needs Python");
    refuse(
      "restore access to the repository policy and rerun report",
      "error: cannot read the repository policy",
    );
  }
  // Python `_project_options` drops invalid (None) policy fields and ignores unrelated errors.
  const rawRepo = policy.fields.get("Repo-name");
  const rawLang = policy.fields.get("Owner-language");
  const rawAcks = policy.fields.get("Report-acks");
  return {
    boardPolicy: policy.fields.has("Board"),
    ...(rawRepo !== undefined && DECLARED_REPO.test(rawRepo) && rawRepo !== "." && rawRepo !== ".."
      ? { repoName: rawRepo }
      : {}),
    ...(rawLang !== undefined && OWNER_LANGUAGE.test(rawLang) ? { language: rawLang } : {}),
    ...(rawAcks === "true" || rawAcks === "false" ? { acks: rawAcks === "true" } : {}),
  };
}

function resolveCandidate(raw: string, alias: (name: string) => string): string | undefined {
  const key = reportRepoKey(raw);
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
    const fromOrigin = resolveCandidate(reportOriginPath(url), alias);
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

function ownerLanguage(assets: YamlMap, policyLang: string | undefined): string | undefined {
  const pref = preference(assets, "owner_language");
  if (typeof pref === "string" && OWNER_LANGUAGE.test(pref)) return pref;
  return policyLang;
}

export function reportLanguage(configured: string | undefined, observed: string): string {
  if (observed !== "" && !OWNER_LANGUAGE.test(observed))
    refuse("pass a language tag with --conversation-language");
  return configured ?? (observed || DEFAULT_LANGUAGE);
}

function reportAcks(assets: YamlMap, policyAcks: boolean | undefined): boolean {
  if (policyAcks !== undefined) return policyAcks;
  const opt = preference(assets, "report_acks");
  return typeof opt === "boolean" ? opt : false;
}

/** The flag selects a directory. Prefer its policy, then try the repository root. */
function reportingCheckout(
  env: LedgerEnv & { env: NonNullable<LedgerEnv["env"]> },
  given: string | undefined,
): { cwd: string; policy: CheckoutPolicy } {
  if (given === undefined) {
    const cwd = checkoutRoot(env) ?? env.cwd;
    return { cwd, policy: readCheckoutPolicy(cwd, false) ?? {} };
  }
  const cwd = selectedReportDirectory(given, env.cwd, env.env.HOME);
  const local = readCheckoutPolicy(cwd, true);
  if (local !== undefined) return { cwd, policy: local };
  const root = checkoutRoot({ ...env, cwd });
  const policy = root === undefined || root === cwd ? undefined : readCheckoutPolicy(root, true);
  return { cwd, policy: policy ?? {} };
}

/** Resolve reporting preferences without changing where assets or ledger flags are opened. */
export function reportContext(
  env: LedgerEnv & { env: NonNullable<LedgerEnv["env"]> },
  given: string | undefined,
): ReportContext {
  const { assets, repoKey, rotateAt } = isAbsent(resolve(env.cwd, env.assetsPath))
    ? { assets: new Map(), repoKey: (name: string) => name, rotateAt: ROTATE_BYTES }
    : logAssets(env.cwd, env.assetsPath, env.env, true, true);
  const { cwd, policy } = reportingCheckout(env, given);
  return {
    repo: resolveReportRepo(env, cwd, policy.repoName, repoKey),
    rotateAt,
    language: ownerLanguage(assets, policy.language),
    acks: reportAcks(assets, policy.acks),
    assets,
    boardPolicy: policy.boardPolicy === true,
  };
}
