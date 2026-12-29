import { createHash, randomUUID } from "node:crypto";
import { resolve } from "node:path";

import { preference, type YamlMap } from "../../core/entry.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { deferNow, handled, type SelectionResult } from "../selection/types.ts";
import { parseArgs, plain, type Parsed, type Spec } from "./argv.ts";
import { opsResult, words, type OpsCommandResult, type OpsContext } from "./result.ts";
import {
  boundOf,
  checkUsageLedger,
  emptyExport,
  plansDirOf,
  readUsageAssets,
  requirePlainPaths,
  requirePlainUsagePolicy,
  workspace,
} from "./usage-config.ts";
import {
  mappedSessionRows,
  sessionRows,
  sessionsRoot,
  type SessionRow,
  type Source,
} from "./usage-sessions.ts";
import {
  appendBulk,
  appendUsage,
  loadMapFrom,
  loadSnapshotAttribution,
  orchScriptPath,
  requireExistingSingleLedger,
  UsageWriteFailed,
  type BulkStats,
} from "./usage-store.ts";

const SPEC: Spec = {
  command: "usage",
  valued: words(
    "--from --run-id --role --ref --input --sessions --since --plans-dir --model --estimate --quality --refresh-from --ledger --assets --catalog --now",
  ),
  switches: words("--refresh --skip-incomplete --full"),
  required: ["--from"],
  paths: words("--input --sessions --plans-dir --ledger --assets --catalog"),
  choices: {
    "--from": words("claude codex manual t3"),
    "--role": words("implementer reviewer orchestrator"),
  },
  lastWins: words(
    "--from --run-id --role --ref --input --sessions --since --plans-dir --model --refresh-from --ledger --assets --catalog --now --refresh --skip-incomplete --full",
  ),
};
/** The only flags a bulk session capture takes here. */
const BULK = words("--from --sessions --ledger --assets --now --plans-dir --full");
const SOURCE_BYTES = 64 * 1024 * 1024;
const MAX_ROWS = 10_000;
/** Flags that read a source, a catalog or a plan, or that add refresh and quality fields. */
const UNSUPPORTED = words(
  "--input --sessions --since --model --refresh-from --catalog --refresh --skip-incomplete",
);
const METRICS = words(
  "input_tokens output_tokens cached_input_tokens cache_write_input_tokens duration_ms context_input_tokens context_cached_input_tokens context_window usd",
);
/** Catalog-only fields: `--estimate` rejects them, and a manual run without `--model` leaves them unknown. */
const CATALOG_FIELDS = ["context_window", "usd"];
const RUN_ID = pythonRegex(String.raw`^[A-Za-z0-9._:/-]{1,200}\Z`);
const DIGITS = pythonRegex(String.raw`^[0-9]{1,19}\Z`);
const FS_PATH = pythonRegex(String.raw`^(?:[/~\\]|\.\.?/|[A-Za-z]:)`);
const SAFE = pythonRegex(String.raw`^[A-Za-z0-9._#:-]\Z`);
const RETRY = "action: restore catalog, plans and ledger access, then retry usage";

/** `_clean_ref`: the ledger's historical key for an item label. */
function cleanRef(ref: string): string {
  let label = ref.trim();
  if (FS_PATH.test(label)) {
    let end = label.length;
    while (end > 0 && "/\\".includes(label.charAt(end - 1))) end--;
    label = label.slice(label.slice(0, end).lastIndexOf("/") + 1, end);
  }
  let spelled = "";
  let gap = false;
  for (const char of label) {
    const safe = SAFE.test(char);
    if (safe || !gap) spelled += safe ? char : "-";
    gap = !safe;
  }
  let [start, stop] = [0, spelled.length];
  while (start < stop && spelled.charAt(start) === "-") start++;
  while (stop > start && spelled.charAt(stop - 1) === "-") stop--;
  const cut = spelled.slice(start, stop).slice(0, 64);
  return cut === "" ? "item" : cut;
}

/** `_assignments` for one `--estimate FIELD=N`; a value past 2**53 would not print as Python does. */
function estimateOf(text: string | undefined): readonly [string, number] | undefined {
  if (text === undefined) return undefined;
  const cut = text.indexOf("=");
  const raw = text.slice(cut + 1);
  const name = text.slice(0, cut);
  const real = METRICS.includes(name) && !CATALOG_FIELDS.includes(name);
  if (cut < 0 || !real || !DIGITS.test(raw) || !Number.isSafeInteger(Number(raw)))
    return deferNow("estimate form needs Python");
  return [name, Number(raw)];
}

/** One `_field` per metric in `METRICS` order: unknown unless this run estimated it. */
function usageFields(estimate: readonly [string, number] | undefined): Record<string, unknown> {
  return Object.fromEntries(
    METRICS.map((name) => [
      name,
      estimate?.[0] === name
        ? { value: estimate[1], provenance: "estimated" }
        : { provenance: "unknown" },
    ]),
  );
}

type Stamped = { ts: string; version: string };

/** One ledger line: the entry, then what Python's store adds on write. */
function lineOf(entry: object, stamped: Stamped, host: string): string {
  const { ts, version } = stamped;
  return (
    JSON.stringify({
      ...entry,
      ts,
      host_id: host,
      idempotency_key: randomUUID().replaceAll("-", ""),
      skill_version: version,
    }) + "\n"
  );
}

/** A failed write is final: the row may exist, so it is reported rather than handed to Python. */
function written(run: () => SelectionResult): SelectionResult {
  try {
    return run();
  } catch (error) {
    if (!(error instanceof UsageWriteFailed)) throw error;
    const why = `error: writing the ledger failed (${error.message}); rerun usage to see whether the row exists\n`;
    return handled(1, [RETRY], why);
  }
}

const BULK_CONFLICT = words(
  "--run-id --role --ref --model --estimate --quality --refresh --refresh-from",
);
/** Python checks these with truthiness rather than `is not None`, so `""` does not conflict. */
const TRUTHY_BULK_CONFLICT = words("--role --ref --model --estimate --quality");

/** Pulls `--map-from HARNESS FILE...` out before `parseArgs`, deferring forms it cannot validate. */
function takeMapFrom(argv: readonly string[]): {
  rest: string[];
  mapFrom: string[] | undefined;
} {
  const at = argv.indexOf("--map-from");
  if (at < 0) return { rest: [...argv], mapFrom: undefined };
  if (argv.includes("--map-from", at + 1)) deferNow("repeated --map-from");
  if (argv.some((token) => !plain.test(token))) deferNow("non-ASCII argument");
  const values: string[] = [];
  let end = at + 1;
  while (end < argv.length && !(argv[end] ?? "").startsWith("-")) values.push(argv[end++] ?? "");
  if (values.length === 0) deferNow("flag value needs argparse");
  if (values.slice(1).some((value) => value.trim() === ""))
    deferNow("empty or whitespace --map-from path");
  return { rest: [...argv.slice(0, at), ...argv.slice(end)], mapFrom: values };
}

const SHELL_SAFE = pythonRegex(String.raw`^[A-Za-z0-9_@%+=:,./-]+\Z`);

function shellQuote(value: string): string {
  if (value === "") return "''";
  return SHELL_SAFE.test(value) ? value : "'" + value.replaceAll("'", "'\"'\"'") + "'";
}

function replayAction(
  source: Source,
  mapFrom: readonly string[],
  flags: ReadonlyMap<string, string>,
): string {
  const parts = ["python3", orchScriptPath(), "usage", "--from", source, "--map-from", ...mapFrom];
  for (const name of words("--sessions --assets --plans-dir --now")) {
    const value = flags.get(name);
    if (value !== undefined) parts.push(name, value);
  }
  const cmd = parts.map(shellQuote).join(" ");
  return `action: already-recorded rows keep their first attribution; re-import into a fresh ledger with usage_ledger=$(mktemp) && ${cmd} --ledger "$usage_ledger"`;
}

function formatBulkResult(
  source: Source,
  mapFrom: readonly string[] | undefined,
  flags: ReadonlyMap<string, string>,
  stats: BulkStats,
  invalid: number,
): SelectionResult {
  const duplicates =
    mapFrom !== undefined ? stats.alreadyRecorded : stats.alreadyRecorded + stats.inputDuplicates;
  const parts = [`${stats.added} recorded`, `${duplicates} already recorded`];
  if (mapFrom !== undefined) {
    parts.push(`${stats.matched} matched to plan threads`, `${stats.unknown} unknown`);
    if (stats.inputDuplicates > 0)
      parts.push(`${stats.inputDuplicates} duplicate input row(s) skipped`);
  }
  if (invalid > 0) parts.push(`${invalid} invalid ID(s)`);
  const action =
    mapFrom !== undefined && stats.alreadyRecorded > 0
      ? replayAction(source, mapFrom, flags)
      : "action: none";
  return handled(0, [`usage: ${parts.join(", ")}`, action]);
}

function captureMapped(
  source: Source,
  flags: ReadonlyMap<string, string>,
  ctx: OpsContext,
  assetsArg: string,
  assets: YamlMap,
  mapFrom: readonly string[],
  limit: number,
): { rows: SessionRow[]; invalid: number } | SelectionResult {
  const root = sessionsRoot(flags.get("--sessions"), ctx);
  const explicit = loadMapFrom(ctx.cwd, mapFrom, limit);
  if (explicit.size === 0) {
    const space = workspace(flags, ctx, assetsArg, false);
    requireExistingSingleLedger(space.ledger, ctx.env);
    return handled(1, [
      "action: export T3 sessions or save t3_thread_read results with worktreePath and timestamps",
    ]);
  }
  const repoAliases = preference(assets, "ledger.repo_aliases");
  if (repoAliases instanceof Map && repoAliases.size > 0) deferNow("repo aliases need Python");
  const plansDir = plansDirOf(flags, ctx, assetsArg);
  const { native, mapped } = loadSnapshotAttribution(plansDir, source, cleanRef);
  const aliases = new Map<string, string>();
  explicit.forEach((threads, session) => {
    const known = [...threads].filter((tid) => {
      const attr = mapped(tid);
      return attr.role !== "unknown" || attr.ref !== undefined;
    });
    if (known.length === 1 && known[0] !== undefined) aliases.set(session, known[0]);
  });
  return mappedSessionRows(
    { source, root, limit, assets: resolve(ctx.cwd, assetsArg) },
    aliases,
    native,
    mapped,
  );
}

function recordSessions(
  parsed: Parsed,
  ctx: OpsContext,
  assetsArg: string,
  assets: YamlMap,
  source: Source | "t3",
  mapFrom: readonly string[] | undefined,
): SelectionResult {
  const { flags, on } = parsed;
  if (on.has("--skip-incomplete") || flags.has("--since")) deferNow("session options need Python");
  const allowed = source === "t3" ? [...BULK, "--input"] : BULK;
  const given = [...flags.keys(), ...on];
  if (given.some((name) => !allowed.includes(name) && !BULK_CONFLICT.includes(name)))
    deferNow("only a plain bulk session capture is decided here");
  // Python reaches this refusal through the ledger write path, which creates a missing ledger
  // directory or host-id and reads the ledger before iterating bulk_entries.
  if (given.some((name) => BULK_CONFLICT.includes(name))) {
    if (source === "t3") deferNow("bulk options need Python");
    if (TRUTHY_BULK_CONFLICT.some((name) => flags.get(name) === ""))
      deferNow("empty bulk option needs Python");
    requirePlainPaths(flags, ctx);
    const space = workspace(flags, ctx, assetsArg, false);
    requireExistingSingleLedger(space.ledger, ctx.env);
    return handled(1, [
      "action: omit --run-id, --role, --ref, --model, --estimate, --quality and refresh flags for bulk capture",
    ]);
  }
  requirePlainPaths(flags, ctx);
  const limit = boundOf(assets, "usage_source_bytes", SOURCE_BYTES);
  let captured: { rows: SessionRow[]; invalid: number };
  if (mapFrom !== undefined) {
    if (source === "t3") deferNow("--map-from needs Python");
    const result = captureMapped(source, flags, ctx, assetsArg, assets, mapFrom, limit);
    if (!("rows" in result)) return result;
    captured = result;
  } else {
    const input = flags.get("--input");
    if (source === "t3") {
      if (input === undefined || flags.has("--sessions")) deferNow("T3 source needs Python");
      emptyExport(ctx.cwd, input, limit);
    }
    captured =
      source === "t3"
        ? { rows: [], invalid: 0 }
        : sessionRows({
            source,
            root: sessionsRoot(flags.get("--sessions"), ctx),
            limit,
            assets: resolve(ctx.cwd, assetsArg),
          });
  }
  const { rows, invalid } = captured;
  const providers = assets.get("providers");
  if (
    Array.isArray(providers) &&
    providers.length > 0 &&
    rows.some(({ body }) => Object.hasOwn(body, "service_tier"))
  )
    deferNow("session tiers need the configured provider");
  const space = workspace(flags, ctx, assetsArg, mapFrom === undefined && rows.length > 0);
  const bulk = rows.map(({ key, body, usedMapping, isUnknown }) => ({
    key,
    usedMapping,
    isUnknown,
    line: (host: string): string => lineOf(body, space, host),
  }));
  return written(() => {
    const stats = appendBulk(
      space.ledger,
      ctx.env,
      bulk,
      boundOf(assets, "usage_max_rows", MAX_ROWS),
    );
    return formatBulkResult(source === "t3" ? "claude" : source, mapFrom, flags, stats, invalid);
  });
}

function qualityOf(text: string | undefined, role: string): Record<string, number> | undefined {
  if (text === undefined) return undefined;
  const [key = "", value = "", extra] = text.split("=");
  if (
    role !== "orchestrator" ||
    extra !== undefined ||
    !["rework", "stall", "missed_notice"].includes(key) ||
    !DIGITS.test(value) ||
    !Number.isSafeInteger(Number(value))
  )
    return deferNow("quality signal needs Python");
  return { [key]: Number(value) };
}

/** `usage --from manual --run-id ID --role R` against a single-layout ledger; the rest defers. */
function recordManual(parsed: Parsed, ctx: OpsContext, assetsArg: string): SelectionResult {
  const { flags, on } = parsed;
  const runId = flags.get("--run-id") ?? "";
  const role = flags.get("--role");
  const given = [...flags.keys(), ...on];
  if (flags.get("--from") !== "manual" || given.some((name) => UNSUPPORTED.includes(name)))
    deferNow("only a manual single-run capture is decided here");
  if (role === undefined || !RUN_ID.test(runId)) deferNow("the run identity needs Python");
  const ref = flags.get("--ref") ?? "";
  if (ref.includes("://")) deferNow("Python strips credentials from a URL ref or rejects it");
  const estimate = estimateOf(flags.get("--estimate"));
  const quality = qualityOf(flags.get("--quality"), role);
  const space = workspace(flags, ctx, assetsArg, false);
  const key = createHash("sha256")
    .update(`["manual", ${JSON.stringify(runId)}]`)
    .digest("hex");
  const label = ref === "" ? undefined : cleanRef(ref);
  return written(() => {
    const entry = {
      event: "usage",
      run_key: key,
      source: "manual",
      role,
      usage: usageFields(estimate),
      ...(label === undefined ? {} : { ref: label }),
      ...(quality === undefined ? {} : { quality }),
    };
    const added = appendUsage(space.ledger, ctx.env, key, (host) => lineOf(entry, space, host));
    return handled(0, [added ? "ok: usage recorded" : "ok: usage already recorded"]);
  });
}

export function runUsage(argv: readonly string[], ctx: OpsContext): OpsCommandResult {
  return opsResult((): SelectionResult => {
    const { rest, mapFrom } = takeMapFrom(argv);
    const parsed = parseArgs(SPEC, rest);
    const { flags, on } = parsed;
    if (on.has("--refresh") && flags.has("--refresh-from")) deferNow("exclusive refresh flags");
    const from = flags.get("--from");
    const { assetsArg, raw, assets } = readUsageAssets(flags.get("--assets"), ctx);
    if (preference(assets, "ledger.usage_enabled") !== true)
      return handled(0, ["ok: usage telemetry disabled (preferences.ledger.usage_enabled)"]);
    const bulk =
      from === "claude" ||
      (from === "codex" && flags.has("--sessions")) ||
      (from === "t3" && !flags.has("--run-id") && flags.has("--input"));
    requirePlainUsagePolicy(ctx);
    checkUsageLedger(raw, assets, bulk);
    if (!bulk) {
      if (mapFrom !== undefined) deferNow("--map-from needs Python");
      return recordManual(parsed, ctx, assetsArg);
    }
    return recordSessions(parsed, ctx, assetsArg, assets, from, mapFrom);
  });
}
