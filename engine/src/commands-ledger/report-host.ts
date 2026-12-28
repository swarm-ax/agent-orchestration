import { join } from "node:path";

import { logAssets } from "../commands/ledger/log-assets.ts";
import { logCheckoutRepo } from "../commands/ledger/log-repo.ts";
import { ROTATE_BYTES } from "../commands/ledger/store.ts";
import { readIfPresent } from "../commands/ops/files.ts";
import { loadPolicy, preference, type PolicyFile, type YamlMap } from "../core/entry.ts";
import { pythonRegex } from "../parity/regex.ts";
import { checkoutRoot, repoName } from "./checkout.ts";
import { deferNow, type LedgerEnv } from "./types.ts";

const OWNER_LANGUAGE = pythonRegex(String.raw`^[A-Za-z]{2,8}(?:-[A-Za-z0-9]{1,8})*\Z`);
const DEFAULT_LANGUAGE = "the owner's message language";

export type ReportContext = {
  repo: string;
  rotateAt: number;
  language: string;
  acks: boolean;
};

function readCheckoutPolicy(root: string): { language?: string; acks?: boolean } {
  const read = (file: PolicyFile): Uint8Array | undefined => {
    const body = readIfPresent(join(root, file), 1024 * 1024);
    return body === undefined ? undefined : Buffer.from(body);
  };
  const policy = loadPolicy(root, read);
  if (!policy.found) return {};
  if (policy.errors.length > 0) deferNow("repository policy needs Python");
  const rawLang = policy.fields.get("Owner-language");
  if (rawLang !== undefined && !OWNER_LANGUAGE.test(rawLang))
    deferNow("owner language policy needs Python");
  const rawAcks = policy.fields.get("Report-acks");
  if (rawAcks !== undefined && rawAcks !== "true" && rawAcks !== "false")
    deferNow("report acks policy needs Python");
  return {
    ...(rawLang !== undefined ? { language: rawLang } : {}),
    ...(rawAcks !== undefined ? { acks: rawAcks === "true" } : {}),
  };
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
  return { repo: repoName(env), rotateAt: ROTATE_BYTES, language: DEFAULT_LANGUAGE, acks: false };
}

/** Resolve a configured checkout with the same policy and alias readers as `log`. */
export function configuredReportContext(env: LedgerEnv): ReportContext {
  const caller = env.env ?? deferNow("the caller's environment is unknown");
  const { assets, repoKey, rotateAt } = logAssets(env.cwd, env.assetsPath, caller, true);
  if (assets.has("harnesses")) deferNow("harness overlays");
  const cwd = checkoutRoot(env) ?? env.cwd;
  const repo =
    logCheckoutRepo({ cwd, env: caller }, repoKey) ?? deferNow("repository name needs Python");
  const policy = readCheckoutPolicy(cwd);
  return {
    repo,
    rotateAt,
    language: ownerLanguage(assets, policy.language),
    acks: reportAcks(assets, policy.acks),
  };
}
