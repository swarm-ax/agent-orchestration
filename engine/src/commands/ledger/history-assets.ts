// What `history` takes from assets.yaml: the pending follow-ups and the repository aliases, and only
// from a file whose providers `_provider_choice_errors` cannot warn about.
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { hasDroppedGitStateEnv, parseAssets, preference, type YamlMap } from "../../core/entry.ts";
import { plainNode } from "../../host/text.ts";
import { cleanRef } from "../../projection/clean-ref.ts";
import { repoKey } from "../landing/identity.ts";
import { fromCwd } from "../ops/files.ts";
import { checkoutRoot, readPolicy } from "../selection/io.ts";
import { deferNow } from "../shared/result.ts";
import { aliased, assetView, requirePlainProviders, requireStandardTiers } from "./history-host.ts";
import { logAssets, type LogAssets } from "./log-assets.ts";

type Env = Readonly<Record<string, string | undefined>>;

export { repoKey };
export { namedLedger } from "./log-assets.ts";

export type HistoryAssets = {
  folder: string;
  followups: { ref: string; kind: string }[];
  /** `_alias_repo(_repo_key(name))`. */
  repoKey(name: string): string;
  /** `_alias_repo(name)`: a miss preserves the raw snapshot spelling. */
  snapshotRepo(name: string): string;
  /** For a ledger with `service_tier` rows: what Python then loads, which may warn or fail. */
  checkTiers(): void;
  /** Effective `flag_unapproved_fast` after repo policy `Usage` overrides `assets.yaml`. */
  flagUnapprovedFast?: boolean | undefined;
  /** Whether `preferences.approved_fast` is absent/empty (`false`) or may hold grants (`true`). */
  hasApprovedFast?: boolean | undefined;
  /** Whether `catalog.local.yaml` mentions `standard_service_tiers`. */
  hasLocalTierQuirks?: boolean | undefined;
};

function isPlainIntText(text: string): boolean {
  const digits = text.startsWith("-") ? text.slice(1) : text;
  if (digits === "0") return true;
  if (digits.length === 0 || digits[0] === "0") return false;
  for (let i = 0; i < digits.length; i++) {
    const ch = digits.charCodeAt(i);
    if (ch < 48 || ch > 57) return false;
  }
  return true;
}

function isProvenInt(source: string, key: string, value: number): boolean {
  if (source.includes("&") || source.includes("*") || source.includes("{")) return false;
  let sawValue = false;
  for (const raw of source.split("\n")) {
    const trimmed = raw.trim();
    const line =
      trimmed.startsWith("-") && (trimmed[1] === " " || trimmed[1] === "\t")
        ? trimmed.slice(2).trimStart()
        : trimmed;
    if (!line.startsWith(`${key}:`)) continue;
    const rest = line.slice(key.length + 1).trim();
    if (rest === String(value)) {
      sawValue = true;
      continue;
    }
    if (isPlainIntText(rest) || rest === "true" || rest === "false" || rest === "null") continue;
    if (rest.startsWith('"') || rest.startsWith("'")) continue;
    return false;
  }
  return sawValue;
}

function pyScalarStr(value: unknown, source: string, key: string): string | undefined {
  if (typeof value === "string") return value;
  if (typeof value === "boolean") return value ? "True" : "False";
  if (typeof value === "number" && Number.isSafeInteger(value) && isProvenInt(source, key, value))
    return String(value);
  return undefined;
}

function followupsOf(assets: YamlMap, source: string): HistoryAssets["followups"] {
  const list = assets.get("followups") ?? [];
  // Iterating strings or mappings yields no follow-up records.
  if (list === false || list === 0 || typeof list === "string" || list instanceof Map) return [];
  if (!Array.isArray(list)) return deferNow("followups need Python");
  return list.flatMap((entry): HistoryAssets["followups"] => {
    if (!(entry instanceof Map)) return [];
    const ref = entry.get("ref");
    if (ref === undefined || ref === null) return [];
    const refText = pyScalarStr(ref, source, "ref");
    if (refText === undefined) return deferNow("followup ref needs Python's str()");
    const kind = entry.has("kind") ? entry.get("kind") : "review";
    const kindText = kind === null ? "None" : pyScalarStr(kind, source, "kind");
    if (kindText === undefined) return deferNow("followup kind needs Python");
    return [{ ref: cleanRef(refText) ?? "item", kind: kindText }];
  });
}

function localTierQuirks(folder: string): boolean {
  const localPath = join(folder, "catalog.local.yaml");
  if (!existsSync(localPath)) return false;
  try {
    return readFileSync(localPath, "utf8").includes("standard_service_tiers");
  } catch {
    return true;
  }
}

function hasApprovedFastGrants(assets: YamlMap): boolean {
  const approved = preference(assets, "approved_fast");
  if (approved === undefined || approved === null) return false;
  return !Array.isArray(approved) || approved.length > 0;
}

/** `_flag_unapproved_fast`: repo policy `Usage.flag_unapproved_fast` overrides `assets.yaml`. */
function resolveFlagUnapprovedFast(
  fields: ReadonlyMap<string, string>,
  assets: YamlMap,
): boolean | undefined {
  const raw = fields.get("Usage");
  if (raw !== undefined) {
    try {
      const parsed: unknown = JSON.parse(raw);
      if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
        const value = (parsed as Record<string, unknown>).flag_unapproved_fast;
        if (typeof value === "boolean") return value;
      }
      return undefined;
    } catch {
      return undefined;
    }
  }
  const pref = preference(assets, "usage.flag_unapproved_fast");
  return typeof pref === "boolean" ? pref : true;
}

/**
 * assets.yaml as the calling harness sees it, only in the shapes that change nothing but the pending
 * follow-ups. `guard` sees every file this opens before it is opened, and throws to leave it closed.
 */
export function historyAssets(
  cwd: string,
  given: string,
  env: Env,
  guard: (file: string) => void = () => {},
  validateProviders = true,
): HistoryAssets &
  Pick<LogAssets, "assets" | "rotateAt"> & { text?: string; hasLedgerPolicy?: boolean } {
  if (given.endsWith("/") || given.split("/").includes("..")) deferNow("assets path needs Python");
  guard(fromCwd(cwd, given));
  const {
    path,
    present,
    assets,
    text,
    rotateAt,
    repoKey: snapshotRepo,
  } = logAssets(cwd, given, env, true, true);
  const host = { cwd, assetsPath: given, env };
  const view = aliased(assets) ? assetView(host, assets) : undefined;
  const providers = assets.get("providers");
  const auditAssets =
    !validateProviders && Array.isArray(providers)
      ? new Map(assets).set(
          "providers",
          providers.map((pool) =>
            pool instanceof Map ? new Map([...pool].filter(([key]) => key !== "models")) : pool,
          ),
        )
      : assets;
  requirePlainProviders(auditAssets, text, view !== undefined);
  // Python holds the listing when the checkout's repository policy cannot be read. Its Git gets
  // the whole environment: a Git state variable the engine drops can move the checkout root.
  if (hasDroppedGitStateEnv(env)) deferNow("GIT_* variables need Python");
  const root = checkoutRoot(cwd, env);
  for (const file of [".agents/orchestration.md", "AGENTS.md"]) guard(join(root, file));
  const { errors, fields } = readPolicy(root, () => [], true);
  if (errors.some((error) => error.startsWith("cannot read ")))
    deferNow("repository policy is unreadable");
  const checkTiers = (): void => {
    if (errors.length > 0) deferNow("policy errors may warn");
    const flag = preference(assets, "usage.flag_unapproved_fast");
    if (flag !== undefined && typeof flag !== "boolean") deferNow("usage.flag_unapproved_fast");
    if (present) {
      parseAssets(text, path, plainNode, false, true);
      assetView(host, assets);
    }
    requireStandardTiers(host);
  };
  return {
    folder: dirname(path),
    followups: followupsOf(assets, text),
    repoKey: view === undefined ? repoKey : (name) => view.repoKey(name),
    snapshotRepo,
    checkTiers,
    flagUnapprovedFast: resolveFlagUnapprovedFast(fields, assets),
    hasApprovedFast: hasApprovedFastGrants(assets),
    hasLocalTierQuirks: localTierQuirks(dirname(path)),
    assets,
    rotateAt,
    text,
    hasLedgerPolicy: fields.has("Ledger") || errors.length > 0,
  };
}
