import { createHash, randomUUID } from "node:crypto";
import { join, resolve } from "node:path";

import { preference, type YamlMap } from "../../core/entry.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { deferNow, handled, type SelectionResult } from "../selection/types.ts";
import { parseArgs, plain, type Parsed, type Spec } from "./argv.ts";
import { finish, opsResult, words, type OpsCommandResult, type OpsContext } from "./result.ts";
import {
  boundOf,
  checkUsageLedger,
  flagStamp,
  fromCwd,
  poolsOf,
  plansDirOf,
  readUsageAssets,
  requirePlainPaths,
  usagePolicy,
  type UsagePolicy,
  workspace,
} from "./usage-config.ts";
import {
  entryOf,
  lookupIn,
  MODEL,
  USAGE_METRICS,
  singleObservation,
  t3Observations,
  floatRepr,
  importAntigravity,
  mappedSessionRows,
  sessionRows,
  sessionsRoot,
  tryStampOf,
  stampOf,
  validRunId,
  type Captured,
  type Instant,
  type Source,
} from "./usage-sessions.ts";
import {
  appendBulk,
  appendUsage,
  MAX_ROWS,
  prepareBulkError,
  loadMapFrom,
  loadSnapshotAttribution,
  orchScriptPath,
  requireExistingSingleLedger,
  rowLine,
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
    "--from": words("claude codex manual t3 antigravity"),
    "--role": words("implementer reviewer orchestrator"),
  },
  lastWins: words(
    "--from --run-id --role --input --sessions --since --plans-dir --model --refresh-from --ledger --assets --catalog --now --refresh --skip-incomplete --full",
  ),
  repeat: words("--estimate --quality"),
  exclusive: [words("--refresh --refresh-from")],
};
/** The only flags a bulk session capture takes here. */
const BULK = words(
  "--from --sessions --ledger --assets --now --plans-dir --full --input --since --skip-incomplete",
);
const SOURCE_BYTES = 64 * 1024 * 1024;
const ROW_LIMIT =
  "action: usage row limit reached; review preferences.ledger.usage_max_rows and repo Ledger policy";
const QUALITY_FIELDS = words("rework stall missed_notice");
const SINGLE_RUN_SOURCES = words("codex manual t3");
const DIGITS = pythonRegex(String.raw`^[0-9]{1,19}\Z`);
const ISO_START = pythonRegex(String.raw`^[0-9]{4}`);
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

/** `_assignments` for repeated `FIELD=N` flags; values past 2**53 defer because JSON rounds them. */
function parseAssignments(
  items: readonly string[] | undefined,
  fields: readonly string[],
  flag: string,
): { ok: true; values: Record<string, number> } | { ok: false; result: SelectionResult } {
  const result: Record<string, number> = {};
  for (const item of items ?? []) {
    const cut = item.indexOf("=");
    const name = cut < 0 ? item : item.slice(0, cut);
    const raw = cut < 0 ? "" : item.slice(cut + 1);
    const valid = fields.includes(name) && !Object.hasOwn(result, name) && DIGITS.test(raw);
    if (!valid)
      return {
        ok: false,
        result: handled(1, [
          `action: pass each field at most once with ${flag} FIELD=N (${fields.join(", ")})`,
        ]),
      };
    const numeric = Number(raw);
    if (!Number.isSafeInteger(numeric)) return deferNow(`${flag} value needs Python`);
    result[name] = numeric;
  }
  return { ok: true, values: result };
}

function runKeyOf(source: string, runId: string): string {
  return createHash("sha256")
    .update(`[${JSON.stringify(source)}, ${JSON.stringify(runId)}]`)
    .digest("hex");
}

function parseRefreshFrom(
  text: string | undefined,
  usageKey: string,
): string | undefined | SelectionResult {
  if (text === undefined) return undefined;
  const cut = text.indexOf(":");
  const source = cut < 0 ? text : text.slice(0, cut);
  const runId = cut < 0 ? "" : text.slice(cut + 1);
  if (runId === "")
    return handled(1, ["action: pass --refresh-from SOURCE:ID with the preceding turn ID"]);
  if (!SINGLE_RUN_SOURCES.includes(source))
    return handled(1, [
      "action: --refresh-from source must be codex, manual, or t3 (use SOURCE:ID)",
    ]);
  if (!validRunId(runId))
    return handled(1, ["action: pass --refresh-from SOURCE:ID with a valid preceding turn ID"]);
  const previous = runKeyOf(source, runId);
  if (previous === usageKey) return handled(1, ["action: link the refresh to a different run"]);
  return previous;
}

type Stamped = { ts: string; version: string };

function estimatedUsd(entry: object): number | undefined {
  if (!("usage" in entry) || typeof entry.usage !== "object" || entry.usage === null)
    return undefined;
  const usd = (entry.usage as Record<string, unknown>).usd;
  if (typeof usd !== "object" || usd === null) return undefined;
  const field = usd as Record<string, unknown>;
  return field.provenance === "estimated" && typeof field.value === "number"
    ? field.value
    : undefined;
}

/** One ledger line: the entry, then what Python's store adds on write. */
function lineOf(entry: object, stamped: Stamped, host: string): string {
  const { ts, version } = stamped;
  const line = rowLine({
    ...entry,
    ts,
    host_id: host,
    idempotency_key: randomUUID().replaceAll("-", ""),
    skill_version: version,
  });
  const usd = estimatedUsd(entry);
  if (usd === undefined) return line;
  const needle = `"usd":{"value":${JSON.stringify(usd)},"provenance":"estimated"}`;
  return line.replace(needle, `"usd":{"value":${floatRepr(usd)},"provenance":"estimated"}`);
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

function doubleQuote(value: string): string {
  let out = "";
  for (const ch of value) out += '\\"$`'.includes(ch) ? `\\${ch}` : ch;
  return `"${out}"`;
}

function replayAction(source: Source, mapFrom: readonly string[], parsed: Parsed): string {
  const parts = ["usage", "--from", source, "--map-from", ...mapFrom];
  if (parsed.on.has("--skip-incomplete")) parts.push("--skip-incomplete");
  for (const name of words("--sessions --since --assets --plans-dir --now")) {
    const value = parsed.flags.get(name);
    if (value !== undefined) parts.push(name, value);
  }
  const cmd = `sh ${doubleQuote(orchScriptPath())} ${parts.map(shellQuote).join(" ")}`;
  return `action: already-recorded rows keep their first attribution; re-import into a fresh ledger with usage_ledger=$(mktemp) && ${cmd} --ledger "$usage_ledger"`;
}

function formatBulkResult(
  source: Source,
  mapFrom: readonly string[] | undefined,
  parsed: Parsed,
  stats: BulkStats,
  captured: Captured,
): SelectionResult {
  // The Python generator stops at the first excess new row, including skips up to that row.
  const consumed = stats.added + stats.alreadyRecorded + stats.inputDuplicates;
  const skipped = stats.overLimit ? captured.rows[consumed]?.skipped : undefined;
  const invalid = skipped?.invalid ?? captured.invalid;
  const undated = skipped?.undated ?? captured.undated;
  const duplicates =
    mapFrom !== undefined ? stats.alreadyRecorded : stats.alreadyRecorded + stats.inputDuplicates;
  const parts = [`${stats.added} recorded`, `${duplicates} already recorded`];
  if (mapFrom !== undefined) {
    parts.push(`${stats.matched} matched to plan threads`, `${stats.unknown} unknown`);
    if (stats.inputDuplicates > 0)
      parts.push(`${stats.inputDuplicates} duplicate input row(s) skipped`);
  }
  if (invalid > 0) parts.push(`${invalid} invalid ID(s)`);
  if (undated > 0)
    parts.push(`${undated} without a ${source === "claude" ? "response" : "terminal"} timestamp`);
  if (stats.overLimit) return handled(1, [`usage: ${parts.join(", ")}`, ROW_LIMIT]);
  const action =
    mapFrom !== undefined && stats.alreadyRecorded > 0
      ? replayAction(source, mapFrom, parsed)
      : "action: none";
  return handled(0, [`usage: ${parts.join(", ")}`, action]);
}

type DirectoryMode = {
  source: Source;
  since: Instant | undefined;
  mapFrom: readonly string[] | undefined;
};
type BulkMode = DirectoryMode | { source: "t3"; input: string };

function missingSessions(
  flags: ReadonlyMap<string, string>,
  ctx: OpsContext,
  assetsArg: string,
): never {
  prepareBulkError(workspace(flags, ctx, assetsArg, false).ledger, ctx.env);
  return finish(1, ["action: pass a readable sessions directory with --sessions"]);
}

function captureMapped(
  { source, since }: DirectoryMode,
  flags: ReadonlyMap<string, string>,
  ctx: OpsContext,
  assetsArg: string,
  assets: YamlMap,
  mapFrom: readonly string[],
  limit: number,
): Captured | SelectionResult {
  const root = sessionsRoot(flags.get("--sessions"), ctx) ?? missingSessions(flags, ctx, assetsArg);
  const evidence = loadMapFrom(ctx.cwd, mapFrom, limit, tryStampOf);
  if (evidence.explicit.size === 0 && evidence.windowsByKey.size === 0) {
    const space = workspace(flags, ctx, assetsArg, false);
    requireExistingSingleLedger(space.ledger, ctx.env);
    return handled(1, [
      "action: export T3 sessions or save t3_thread_read results with worktreePath and timestamps",
    ]);
  }
  const { native, mapped } = observedAttrs(flags, ctx, assetsArg, assets, source);
  const aliases = new Map<string, string>();
  evidence.explicit.forEach((threads, session) => {
    const known = [...threads].filter((tid) => {
      const attr = mapped(tid);
      return attr.role !== "unknown" || attr.ref !== undefined;
    });
    if (known.length === 1 && known[0] !== undefined) aliases.set(session, known[0]);
  });
  return mappedSessionRows(
    {
      source,
      root,
      limit,
      since,
      assets: resolve(ctx.cwd, assetsArg),
    },
    aliases,
    native,
    mapped,
    undefined,
    evidence,
  );
}

const KNOWN_R_FLAGS = words("--run-id --role --ref --refresh --refresh-from --repo");

/** Matches `_LazyCommands._safe_ref_args`: defer if any `--ref` (or prefix/glued `--ref*`) holds `://`. */
function deferUrlRef(argv: readonly string[]): void {
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i] ?? "";
    if (token === "--") break;
    const eq = token.indexOf("=");
    const flag = eq < 0 ? token : token.slice(0, eq);
    if (!flag.startsWith("--r") || (flag !== "--ref" && KNOWN_R_FLAGS.includes(flag))) continue;
    if (flag !== "--ref") {
      const matches = KNOWN_R_FLAGS.filter((name) => name.startsWith(flag));
      if (!matches.includes("--ref") && !(matches.length === 0 && flag.startsWith("--ref")))
        continue;
    }
    const value = eq >= 0 ? token.slice(eq + 1) : (argv[++i] ?? "");
    if (eq < 0 && value.startsWith("-")) {
      i--;
      continue;
    }
    if (value.includes("://")) deferNow("Python strips credentials from a URL ref or rejects it");
  }
}

function ensureBulkLedger(
  flags: ReadonlyMap<string, string>,
  ctx: OpsContext,
  assetsArg: string,
): void {
  requirePlainPaths(flags, ctx);
  const space = workspace(flags, ctx, assetsArg, false);
  requireExistingSingleLedger(space.ledger, ctx.env);
}

function checkBulkMode(
  flags: ReadonlyMap<string, string>,
  ctx: OpsContext,
  assetsArg: string,
  source: Source | "t3" | "manual",
  mapFrom: readonly string[] | undefined,
): SelectionResult | BulkMode {
  const since = flags.get("--since");
  if (since !== undefined && (source === "manual" || source === "t3" || !ISO_START.test(since))) {
    ensureBulkLedger(flags, ctx, assetsArg);
    return handled(1, [
      "action: pass an ISO timestamp with a UTC offset to --since for bulk Claude or Codex",
    ]);
  }
  const cutoff = stampOf(since);
  const input = flags.get("--input");
  if (mapFrom !== undefined && (source === "manual" || source === "t3" || input !== undefined)) {
    ensureBulkLedger(flags, ctx, assetsArg);
    return handled(1, ["action: use --map-from only with bulk Claude or Codex session capture"]);
  }
  if (source === "t3" && input !== undefined && input !== "" && !flags.has("--sessions"))
    return { source, input };
  if (source === "manual" || source === "t3" || input !== undefined) {
    ensureBulkLedger(flags, ctx, assetsArg);
    return handled(1, [
      "action: use --from claude or codex with --sessions DIR, or --from t3 --input FILE for bulk capture",
    ]);
  }
  if (source === "codex" && !flags.has("--sessions")) {
    ensureBulkLedger(flags, ctx, assetsArg);
    return handled(1, ["action: pass a readable sessions directory with --sessions"]);
  }
  return { source, since: cutoff, mapFrom };
}

function recordSessions(
  parsed: Parsed,
  ctx: OpsContext,
  assetsArg: string,
  assets: YamlMap,
  source: Source | "t3" | "manual",
  mapFrom: readonly string[] | undefined,
  policy: UsagePolicy,
): SelectionResult {
  const { flags, on } = parsed;
  const allowed = source === "t3" ? [...BULK, "--catalog"] : BULK;
  const given = [...flags.keys(), ...on];
  if (given.some((name) => !allowed.includes(name) && !BULK_CONFLICT.includes(name)))
    deferNow("only a plain bulk session capture is decided here");
  // Python reaches this refusal through the ledger write path, which creates a missing ledger
  // directory or host-id and reads the ledger before iterating bulk_entries.
  if (given.some((name) => BULK_CONFLICT.includes(name))) {
    if (TRUTHY_BULK_CONFLICT.some((name) => flags.get(name) === ""))
      deferNow("empty bulk option needs Python");
    ensureBulkLedger(flags, ctx, assetsArg);
    return handled(1, [
      "action: omit --run-id, --role, --ref, --model, --estimate, --quality and refresh flags for bulk capture",
    ]);
  }
  const mode = checkBulkMode(flags, ctx, assetsArg, source, mapFrom);
  if ("kind" in mode) return mode;
  requirePlainPaths(flags, ctx);
  const limit = boundOf(assets, "usage_source_bytes", SOURCE_BYTES, policy);
  let captured: Captured;
  if (mode.source === "t3") {
    captured = captureT3(mode.input, flags, ctx, assetsArg, assets, limit);
  } else if (mode.mapFrom !== undefined) {
    const result = captureMapped(mode, flags, ctx, assetsArg, assets, mode.mapFrom, limit);
    if (!("rows" in result)) return result;
    captured = result;
  } else {
    captured = sessionRows({
      source: mode.source,
      root: sessionsRoot(flags.get("--sessions"), ctx) ?? missingSessions(flags, ctx, assetsArg),
      limit,
      since: mode.since,
      assets: resolve(ctx.cwd, assetsArg),
    });
  }
  const { rows } = captured;
  if (
    source !== "t3" &&
    poolsOf(assets.get("providers")).length > 0 &&
    rows.some(({ body }) => Object.hasOwn(body, "service_tier"))
  )
    deferNow("session tiers need the configured provider");
  const space = workspace(
    flags,
    ctx,
    assetsArg,
    source !== "t3" && mapFrom === undefined && rows.length > 0,
  );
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
      boundOf(assets, "usage_max_rows", MAX_ROWS, policy),
      mapFrom === undefined ? "bulk" : "defer",
    );
    return formatBulkResult(
      mode.source === "t3" ? "claude" : mode.source,
      mapFrom,
      parsed,
      stats,
      captured,
    );
  });
}

type SingleRunArgs = {
  key: string;
  previous: string | undefined;
  estimates: Record<string, number>;
  quality: Record<string, number> | undefined;
  refresh: boolean;
};

function validateSingleRun(parsed: Parsed, source: string): SingleRunArgs | SelectionResult {
  const { flags, on, repeated } = parsed;
  const runId = flags.get("--run-id") ?? "";
  const role = flags.get("--role");
  if (runId === "" || role === undefined)
    return handled(1, [
      "action: pass --run-id and --role for a single run, --sessions for bulk Claude or Codex, or --input without --run-id for bulk T3",
    ]);
  if (!validRunId(runId))
    return handled(1, [
      "action: pass --run-id with a turn ID of 1–200 characters matching [A-Za-z0-9._:/-]+ after up to four percent decodes (%XX)",
    ]);
  const key = runKeyOf(source, runId);
  const previous = parseRefreshFrom(flags.get("--refresh-from"), key);
  if (typeof previous === "object") return previous;
  const qualityRaw = parseAssignments(repeated.get("--quality"), QUALITY_FIELDS, "--quality");
  if (!qualityRaw.ok) return qualityRaw.result;
  const estimates = parseAssignments(repeated.get("--estimate"), USAGE_METRICS, "--estimate");
  if (!estimates.ok) return estimates.result;
  const refresh = on.has("--refresh");
  const hasQuality = Object.keys(qualityRaw.values).length > 0;
  if (role !== "orchestrator" && (refresh || previous !== undefined || hasQuality))
    return handled(1, ["action: use refresh and quality flags with --role orchestrator"]);
  return {
    key,
    previous,
    estimates: estimates.values,
    quality: hasQuality ? qualityRaw.values : undefined,
    refresh,
  };
}

function observedAttrs(
  flags: ReadonlyMap<string, string>,
  ctx: OpsContext,
  assetsArg: string,
  assets: YamlMap,
  source: string,
) {
  const aliases = preference(assets, "ledger.repo_aliases");
  if (aliases instanceof Map && aliases.size > 0) deferNow("repo aliases need Python");
  return loadSnapshotAttribution(plansDirOf(flags, ctx, assetsArg), source, cleanRef);
}

function lookupOf(flags: ReadonlyMap<string, string>, ctx: OpsContext, assetsArg: string) {
  const catalog = flags.get("--catalog");
  return lookupIn(
    resolve(ctx.cwd, assetsArg),
    catalog === undefined ? undefined : fromCwd(ctx.cwd, catalog),
  );
}

function captureT3(
  input: string,
  flags: ReadonlyMap<string, string>,
  ctx: OpsContext,
  assetsArg: string,
  assets: YamlMap,
  limit: number,
): Captured {
  const observed = t3Observations(ctx.cwd, input, limit, () =>
    prepareBulkError(workspace(flags, ctx, assetsArg, false).ledger, ctx.env),
  );
  const attr =
    observed.length > 0 ? observedAttrs(flags, ctx, assetsArg, assets, "t3").native : undefined;
  const lookup = lookupOf(flags, ctx, assetsArg);
  const rows: Captured["rows"] = [];
  let invalid = 0;
  for (const seen of observed) {
    if (seen.run === undefined) invalid++;
    else
      rows.push({
        ...entryOf("t3", seen.run, seen, lookup, attr?.(seen.thread)),
        skipped: { invalid, undated: 0 },
      });
  }
  return { rows, invalid, undated: 0 };
}

function recordSingle(
  from: "manual" | "codex" | "t3",
  parsed: Parsed,
  ctx: OpsContext,
  assetsArg: string,
  assets: YamlMap,
  policy: UsagePolicy,
  splitImport: boolean,
): SelectionResult {
  const { flags } = parsed;
  const space = workspace(flags, ctx, assetsArg, false);
  const validated = validateSingleRun(parsed, from);
  if ("kind" in validated) return validated;
  const model = flags.get("--model") ?? "";
  if (model !== "" && !MODEL.test(model)) return deferNow("model ID needs Python");
  const run = flags.get("--run-id") ?? "";
  const limit = boundOf(assets, "usage_source_bytes", SOURCE_BYTES, policy);
  const input = flags.get("--input");
  if (input !== undefined) requirePlainPaths(flags, ctx);
  const seen = singleObservation(ctx.cwd, from, input, limit, run, splitImport);
  const { key, previous, estimates, quality, refresh } = validated;
  const ref = flags.get("--ref") ?? "";
  const plan =
    seen.thread === undefined
      ? undefined
      : observedAttrs(flags, ctx, assetsArg, assets, from).native(seen.thread);
  const attr = {
    role: flags.get("--role") ?? "unknown",
    repo: plan?.repo,
    ref: ref === "" ? plan?.ref : cleanRef(ref),
  };
  if (
    from === "codex" &&
    typeof seen.tier === "string" &&
    poolsOf(assets.get("providers")).length > 0
  )
    deferNow("session tiers need the configured provider");
  const body = entryOf(from, run, seen, lookupOf(flags, ctx, assetsArg), attr, false, undefined, {
    model: model === "" ? undefined : model,
    estimates,
  }).body;
  Object.assign(body, {
    refresh: refresh || previous !== undefined ? true : undefined,
    refresh_from: previous,
    quality,
  });
  return written(() => {
    const line = (host: string) => lineOf(body, space, host);
    const cap = boundOf(assets, "usage_max_rows", MAX_ROWS, policy);
    const stats = appendUsage(space.ledger, ctx.env, key, line, cap);
    if (stats.overLimit) return handled(1, [ROW_LIMIT]);
    return handled(0, [stats.added > 0 ? "ok: usage recorded" : "ok: usage already recorded"]);
  });
}

function recordAntigravity(
  parsed: Parsed,
  ctx: OpsContext,
  assetsArg: string,
  assets: YamlMap,
  mapFrom: readonly string[] | undefined,
  policy: UsagePolicy,
): SelectionResult {
  const { flags, on } = parsed;
  if (
    mapFrom !== undefined ||
    [...flags.keys(), ...on].some(
      (name) => !words("--from --sessions --ledger --assets --now").includes(name),
    )
  )
    return handled(1, [
      "action: use --from antigravity with optional --sessions, --ledger, --assets and --now",
    ]);
  const home = ctx.env.HOME;
  if (home === undefined || home === "")
    return handled(1, [
      "action: set HOME to the directory containing .t3 and retry usage --from antigravity",
    ]);
  requirePlainPaths(flags, ctx);
  const space = workspace(flags, ctx, assetsArg, false);
  const root = resolve(
    ctx.cwd,
    flags.get("--sessions") ?? join(home, ".t3/userdata/providers/antigravity"),
  );
  const state = join(
    ctx.env.XDG_STATE_HOME ?? join(home, ".local/state"),
    "agent-orchestration",
    "usage",
  );
  return importAntigravity(
    root,
    state,
    space.ledger,
    ctx,
    space.ts,
    space.version,
    boundOf(assets, "usage_max_rows", MAX_ROWS, policy),
  );
}

function isBulk(
  from: string | undefined,
  flags: ReadonlyMap<string, string>,
  mapFrom: readonly string[] | undefined,
): boolean {
  return (
    from === "claude" ||
    from === "antigravity" ||
    flags.has("--sessions") ||
    flags.has("--since") ||
    mapFrom !== undefined ||
    (from === "t3" && !flags.has("--run-id") && flags.has("--input"))
  );
}

export function runUsage(argv: readonly string[], ctx: OpsContext): OpsCommandResult {
  return opsResult((): SelectionResult => {
    deferUrlRef(argv);
    const { rest, mapFrom } = takeMapFrom(argv);
    const parsed = parseArgs(SPEC, rest);
    const { flags, on } = parsed;
    const from = flags.get("--from");
    const { assetsArg, raw, assets } = readUsageAssets(flags.get("--assets"), ctx);
    if (preference(assets, "ledger.usage_enabled") !== true)
      return handled(0, ["ok: usage telemetry disabled (preferences.ledger.usage_enabled)"]);
    const bulk = isBulk(from, flags, mapFrom);
    const policy = usagePolicy(ctx);
    if (policy.usage_enabled === false)
      return handled(0, ["ok: usage telemetry disabled (repo Ledger policy)"]);
    const splitImport =
      !bulk &&
      flags.has("--input") &&
      preference(raw, "ledger.layout") === "split" &&
      preference(raw, "ledger.retention_enabled") === true;
    checkUsageLedger(raw, assets, splitImport);
    if (
      on.has("--skip-incomplete") &&
      !(mapFrom !== undefined && (from === "claude" || from === "codex"))
    ) {
      if (flags.get("--now") !== undefined) flagStamp(flags.get("--now") ?? "");
      return handled(1, ["action: use --skip-incomplete with bulk Claude or Codex --map-from"]);
    }
    if (from === "antigravity")
      return recordAntigravity(parsed, ctx, assetsArg, assets, mapFrom, policy);
    if (from !== "claude" && from !== "codex" && from !== "manual" && from !== "t3")
      deferNow("invalid choice");
    if (!bulk && from !== "claude")
      return recordSingle(from, parsed, ctx, assetsArg, assets, policy, splitImport);
    return recordSessions(parsed, ctx, assetsArg, assets, from, mapFrom, policy);
  });
}
