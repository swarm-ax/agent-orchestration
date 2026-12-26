import { createHash, randomUUID } from "node:crypto";
import { dirname, join, resolve } from "node:path";

import {
  ASSETS_ENV,
  loadAssets,
  loadPolicy,
  preference,
  runGit,
  spawnTextExec,
  type PolicyFile,
  type YamlMap,
} from "../../core/entry.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { deferNow, handled, type SelectionResult } from "../selection/types.ts";
import { parseArgs, type Parsed, type Spec } from "./argv.ts";
import { assetsFile, fromCwd, readIfPresent } from "./files.ts";
import { opsResult, words, type OpsCommandResult, type OpsContext } from "./result.ts";
import { sessionRows, sessionsRoot, type Source } from "./usage-sessions.ts";
import {
  appendBulk,
  appendUsage,
  physical,
  readPlain,
  requireQuietPlans,
  skillVersion,
  stampOf,
  UsageWriteFailed,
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
};
const HARNESS_ENV = ["AGENT_ORCHESTRATION_HARNESS", "T3CODE_THREAD_ID", "CODEX_THREAD_ID"];
/** The only flags a bulk session capture takes here. */
const BULK = words("--from --sessions --ledger --assets --now --plans-dir --full");
const SOURCE_BYTES = 64 * 1024 * 1024;
const MAX_ROWS = 10_000;
/** Flags that read a source, a catalog or a plan, or that add refresh and quality fields. */
const UNSUPPORTED = words(
  "--input --sessions --since --model --quality --refresh-from --catalog --refresh --skip-incomplete",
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
const strictText = new TextDecoder("utf-8", { fatal: true });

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

/** `_usage_project_policy`: a checkout that declares a policy may switch usage off or cap rows. */
function requireNoPolicy(ctx: OpsContext): void {
  if (Object.keys(ctx.env).some((name) => name.startsWith("GIT_")))
    deferNow("GIT_* variables need Python");
  const top = runGit(spawnTextExec, ["rev-parse", "--show-toplevel"], {
    cwd: ctx.cwd,
    env: ctx.env,
  });
  const found = top.code === 0 ? top.stdout.trim() : "";
  const root = found === "" ? ctx.cwd : found;
  const read = (file: PolicyFile): Uint8Array | undefined => {
    const bytes = readPlain(join(root, file));
    if (bytes !== undefined) strictText.decode(bytes);
    return bytes;
  };
  if (loadPolicy(root, read).found) deferNow("the checkout declares an orchestration policy");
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

type Ledger = Stamped & { beside: string; cwd: string; ledger: string };

/** What every capture needs first: quiet plans, no repo policy, the stamp and the ledger path. */
function workspace(flags: ReadonlyMap<string, string>, ctx: OpsContext, assetsArg: string): Ledger {
  if (assetsArg.startsWith("//")) deferNow("the assets path form needs Python");
  const cwd = physical(ctx.cwd);
  const beside = dirname(resolve(cwd, assetsArg));
  const plans = flags.get("--plans-dir");
  if (plans?.startsWith("~") === true) deferNow("the plans path form needs Python");
  requireQuietPlans(plans === undefined ? join(beside, "plans") : fromCwd(cwd, plans));
  requireNoPolicy(ctx);
  const ts = stampOf(flags, ctx);
  const own = flags.get("--ledger");
  const ledger = own === undefined ? join(beside, "ledger.jsonl") : fromCwd(cwd, own);
  return { beside, cwd, ledger, ts, version: skillVersion() };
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

/** A positive integer preference, capped at the default: a YAML float reads here as an integer. */
function boundOf(assets: YamlMap, key: string, fallback: number): number {
  const value = preference(assets, `ledger.${key}`);
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0
    ? Math.min(value, fallback)
    : fallback;
}

/** `join` and `resolve` would read these forms differently from the system or from Python. */
function requirePlainPaths(flags: ReadonlyMap<string, string>, ctx: OpsContext): void {
  const given = words("--sessions --ledger --assets --plans-dir").map((name) => flags.get(name));
  const override = ctx.env[ASSETS_ENV];
  const env = [ctx.env.HOME, override === "" ? undefined : override];
  for (const path of [...given, ...env]) {
    if (path === undefined) continue;
    const odd = path === "" || path.startsWith("~") || path.endsWith("/");
    if (odd || path.split("/").includes("..")) deferNow("a path form needs Python");
  }
}

/** `usage --from claude|codex` in bulk: every complete session, unattributed; the rest defers. */
function recordSessions(
  parsed: Parsed,
  ctx: OpsContext,
  assetsArg: string,
  assets: YamlMap,
  source: Source,
): SelectionResult {
  const { flags, on } = parsed;
  if ([...flags.keys(), ...on].some((name) => !BULK.includes(name)))
    deferNow("only a plain bulk session capture is decided here");
  const allowed = words("usage_enabled usage_max_rows usage_source_bytes");
  const layout = preference(assets, "ledger");
  if (!(layout instanceof Map) || [...layout.keys()].some((key) => !allowed.includes(String(key))))
    deferNow("other ledger preferences change what is written");
  requirePlainPaths(flags, ctx);
  const space = workspace(flags, ctx, assetsArg);
  const { rows, invalid } = sessionRows({
    source,
    root: sessionsRoot(flags.get("--sessions"), ctx),
    limit: boundOf(assets, "usage_source_bytes", SOURCE_BYTES),
    assets: resolve(space.cwd, assetsArg),
  });
  const bulk = rows.map(({ key, body }) => ({
    key,
    line: (host: string): string => lineOf(body, space, host),
  }));
  return written(() => {
    const added = appendBulk(
      space.ledger,
      ctx.env,
      bulk,
      boundOf(assets, "usage_max_rows", MAX_ROWS),
    );
    const skipped = invalid === 0 ? "" : `, ${invalid} invalid ID(s)`;
    const summary = `usage: ${added} recorded, ${rows.length - added} already recorded`;
    return handled(0, [summary + skipped, "action: none"]);
  });
}

/** `usage --from manual --run-id ID --role R` against a single-layout ledger; the rest defers. */
function recordManual(
  parsed: Parsed,
  ctx: OpsContext,
  assetsArg: string,
  assets: YamlMap,
): SelectionResult {
  const { flags, on } = parsed;
  const runId = flags.get("--run-id") ?? "";
  const role = flags.get("--role");
  const given = [...flags.keys(), ...on];
  if (flags.get("--from") !== "manual" || given.some((name) => UNSUPPORTED.includes(name)))
    deferNow("only a manual single-run capture is decided here");
  if (role === undefined || !RUN_ID.test(runId)) deferNow("the run identity needs Python");
  const ref = flags.get("--ref") ?? "";
  if (ref.includes("://")) deferNow("Python strips credentials from a URL ref or rejects it");
  const layout = preference(assets, "ledger");
  if (!(layout instanceof Map) || layout.size !== 1)
    deferNow("other ledger preferences change what is written");
  const estimate = estimateOf(flags.get("--estimate"));
  const space = workspace(flags, ctx, assetsArg);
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
    };
    const added = appendUsage(space.ledger, ctx.env, key, (host) => lineOf(entry, space, host));
    return handled(0, [added ? "ok: usage recorded" : "ok: usage already recorded"]);
  });
}

export function runUsage(argv: readonly string[], ctx: OpsContext): OpsCommandResult {
  return opsResult((): SelectionResult => {
    const parsed = parseArgs(SPEC, argv);
    const { flags, on } = parsed;
    if (on.has("--refresh") && flags.has("--refresh-from")) deferNow("exclusive refresh flags");
    const from = flags.get("--from");
    if (
      from !== "claude" &&
      from !== "codex" &&
      HARNESS_ENV.some((name) => (ctx.env[name] ?? "").trim() !== "")
    )
      deferNow("harness overlay can change the preferences");
    const assetsArg = assetsFile(ctx, flags.get("--assets"));
    const load = loadAssets(fromCwd(ctx.cwd, assetsArg), (file) => {
      const text = readIfPresent(file, 1 << 20);
      return text === undefined ? undefined : Buffer.from(text);
    });
    if (!load.ok) return deferNow(load.message);
    if (load.assets.has("providers") || load.assets.has("harnesses"))
      return deferNow("provider layout overlays the preferences");
    if (preference(load.assets, "ledger.usage_enabled") !== true)
      return handled(0, ["ok: usage telemetry disabled (preferences.ledger.usage_enabled)"]);
    // Without `--sessions`, Codex is a single-run capture.
    return from === "claude" || (from === "codex" && flags.has("--sessions"))
      ? recordSessions(parsed, ctx, assetsArg, load.assets, from)
      : recordManual(parsed, ctx, assetsArg, load.assets);
  });
}
