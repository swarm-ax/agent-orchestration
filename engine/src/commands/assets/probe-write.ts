// Native `probe` write path under lock K (#618 K6).
// Sampling and sample merging belong to AC-16; this handles expired-lockout
// clearing and unseen-followup `seen_at` stamping under lock K.
import { assetsPath, preference } from "../../core/assets.ts";
import { splitLines, strip, type YamlMap } from "../../core/yaml.ts";
import { parseTime, type Now } from "../../reviewer-selection/quota.ts";
import {
  deferNow,
  deferralReason,
  guarded,
  handled,
  type CommandResult,
} from "../shared/result.ts";
import { admitAssetsMapping, resolvePoolId } from "./admit.ts";
import { editFollowups } from "./followups-edit.ts";
import { clearProvider, cloneMap, has, isMap, strOf, type ProbeCtx } from "./probe-merge.ts";
import { finalizeAssetsText, prepareAssetsLines } from "./provider-edit.ts";
import { assetsChangedAction, formatStatusNow, type StatusCommandOptions } from "./status.ts";
import {
  editAssetsTransaction,
  nodeAssetsFileOps,
  resolveAssetsTarget,
  type AssetsFileOps,
  type AssetsTransactionOptions,
} from "./transaction.ts";

export type ProbeCommandOptions = StatusCommandOptions;
type ParsedProbe = {
  readonly assets: string | undefined;
  readonly now: string | undefined;
  readonly provider: string | undefined;
  readonly full: boolean;
};
type PlannedProbe = { readonly bytes: Buffer | undefined; readonly lines: readonly string[] };

const CAP = 10;
const VALUED = new Set(["--assets", "--now", "--catalog", "--provider", "--ledger"]);
const DEFER = new Set([
  "--init",
  "--fresh",
  "--capabilities",
  "--idempotency-key",
  "--available",
  "--low-threshold",
  "--exhausted-threshold",
]);
const UTF8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

function decodeUtf8(bytes: Buffer): string {
  try {
    return UTF8.decode(bytes);
  } catch {
    deferNow("assets are not valid UTF-8");
  }
}

function detectHarness(env: Readonly<Record<string, string | undefined>>): string | undefined {
  const explicit = env.AGENT_ORCHESTRATION_HARNESS;
  if (explicit !== undefined && strip(explicit) !== "") return strip(explicit);
  const t3 = env.T3CODE_THREAD_ID;
  if (t3 !== undefined && strip(t3) !== "") return "t3";
  const codex = env.CODEX_THREAD_ID;
  return codex !== undefined && strip(codex) !== "" ? "codex" : undefined;
}

function assertNoFastTierConfig(
  env: Readonly<Record<string, string | undefined>>,
  home: string,
  ops: AssetsFileOps,
): void {
  const cRaw = env.CODEX_HOME;
  const aRaw = env.CLAUDE_CONFIG_DIR;
  const codexHome = cRaw !== undefined && cRaw !== "" ? cRaw : `${home}/.codex`;
  const claudeHome = aRaw !== undefined && aRaw !== "" ? aRaw : `${home}/.claude`;
  if (codexHome.startsWith("~") || claudeHome.startsWith("~"))
    deferNow("fast-tier config path needs expansion");
  let defer = false;
  for (const cfg of [`${codexHome}/config.toml`, `${claudeHome}/settings.json`]) {
    try {
      defer = defer || ops.lstat(cfg) !== undefined;
    } catch {
      defer = true;
    }
  }
  if (defer) deferNow("fast-tier config check defers to Python");
}

function parseProbeNow(
  rawNow: string | undefined,
  env: Readonly<Record<string, string | undefined>>,
): { iso: string; now: Now } {
  const iso = formatStatusNow(rawNow, env);
  const off =
    (iso.slice(-6, -5) === "-" ? -1 : 1) * (Number(iso.slice(-5, -3)) * 60 + Number(iso.slice(-2)));
  const ms = parseTime(iso, { ms: 0, offsetMinutes: off });
  if (ms === undefined) deferNow("--now is not a valid time");
  return { iso, now: { ms, offsetMinutes: off } };
}

function parseProbeArgv(argv: readonly string[]): ParsedProbe {
  const f = new Map<string, string>();
  let full = false;
  for (let i = 0; i < argv.length; i++) {
    const tok = argv[i] ?? "";
    if (tok === "--") deferNow("-- needs argparse");
    if (tok === "--full") {
      if (full) deferNow("repeated flag");
      full = true;
      continue;
    }
    if (!tok.startsWith("-")) deferNow("unexpected positional argument");
    const cut = tok.indexOf("=");
    const name = cut < 0 ? tok : tok.slice(0, cut);
    if (DEFER.has(name)) deferNow(`${name} defers to Python`);
    if (!VALUED.has(name) || f.has(name)) deferNow("flag needs argparse");
    const val = cut < 0 ? argv[++i] : tok.slice(cut + 1);
    if (val === undefined || val.startsWith("-")) deferNow("flag value needs argparse");
    if ((name === "--assets" || name === "--catalog") && strip(val) === "") deferNow("empty path");
    f.set(name, val);
  }
  return { assets: f.get("--assets"), now: f.get("--now"), provider: f.get("--provider"), full };
}

function inferKind(pool: YamlMap): string | undefined {
  if (strOf(pool, "policy") === "avoid") return undefined;
  const cfg = pool.get("probe");
  const kind = isMap(cfg) ? strOf(cfg, "kind") : undefined;
  if (has(kind)) return kind;
  if (pool.get("pay_per_use") === true) return undefined;
  const id = (strOf(pool, "id") ?? "").toLowerCase();
  return id === "antigravity" || id === "claude" || id === "codex" ? id : undefined;
}

export function hasInvalidGroupValues(providers: readonly YamlMap[]): boolean {
  for (const p of providers) {
    const groups = p.get("groups");
    if (!Array.isArray(groups)) continue;
    for (const g of groups) {
      if (!isMap(g)) continue;
      const name = g.get("name");
      if (name !== undefined && name !== null && typeof name !== "string") return true;
      if (!has(typeof name === "string" ? name : undefined)) continue;
      const pct = g.get("used_percent");
      if (pct !== undefined && pct !== null && (typeof pct !== "number" || !Number.isFinite(pct)))
        return true;
      const models = g.get("models");
      if (Array.isArray(models) && models.some((m) => typeof m !== "string")) return true;
    }
  }
  return false;
}

const READY_PREFIX = ["provider:", "tier:", "family:", "!"];
const FAMILY_HINTS = ["claude", "anthropic", "codex", "openai", "antigravity", "gemini", "google"];

function hasReadyFollowup(assets: YamlMap, providers: readonly YamlMap[]): boolean {
  const raw = assets.get("followups");
  if (!Array.isArray(raw)) return false;
  const anyPool = providers.some(
    (p) =>
      p.get("pay_per_use") !== true &&
      (has(strOf(p, "family")) ||
        isMap(p.get("probe")) ||
        (Array.isArray(p.get("groups")) && (p.get("groups") as unknown[]).length > 0) ||
        FAMILY_HINTS.some((k) => (strOf(p, "id") ?? "").toLowerCase().includes(k))),
  );
  return raw.some((entry) => {
    if (!isMap(entry) || typeof entry.get("needs") !== "string") return false;
    const need = strip(entry.get("needs") as string).toLowerCase();
    return (
      need !== "" &&
      (anyPool || need === "any" || need === "*" || READY_PREFIX.some((p) => need.startsWith(p)))
    );
  });
}

const hasFollowupDate = (e: YamlMap): boolean =>
  ["recorded_at", "after", "seen_at"].some(
    (k) => has(strOf(e, k)) && strip(strOf(e, k) ?? "") !== "",
  );

function stampFollowups(text: string, assets: YamlMap, nowIso: string): string {
  const raw = assets.get("followups");
  if (!Array.isArray(raw) || !raw.some((e) => isMap(e) && !hasFollowupDate(e))) return text;
  const res = editFollowups(text, nowIso, (_a, items) => {
    items.forEach((e, i) => {
      if (!isMap(e) || hasFollowupDate(e)) return;
      const copy = cloneMap(e);
      copy.set("seen_at", nowIso);
      items[i] = copy;
    });
  });
  return res.status === "ok" ? (res.changed ? res.text : text) : deferNow("followups defer");
}

const hasApprovals = (assets: YamlMap): boolean =>
  isMap(assets.get("preferences")) &&
  ["approved_emergency", "approved_fast"].some((k) => {
    const v = (assets.get("preferences") as YamlMap).get(k);
    return Array.isArray(v) && v.length > 0;
  });

const isProbeHome = (p: YamlMap): boolean =>
  isMap(p.get("probe")) &&
  ((p.get("probe") as YamlMap).has("config_dir") || (p.get("probe") as YamlMap).has("codex_home"));

function checkTargets(assets: YamlMap, providers: readonly YamlMap[], parsed: ParsedProbe): void {
  if (providers.some(isProbeHome)) deferNow("pool probe home defers to Python");
  const tid = parsed.provider === undefined ? undefined : resolvePoolId(assets, parsed.provider);
  const targets = providers.filter((p) => tid === undefined || strOf(p, "id") === tid);
  if (parsed.provider !== undefined && targets.length === 0)
    deferNow("missing --provider fallback defers to Python");
  if (targets.some((p) => has(strOf(p, "id")) && inferKind(p) !== undefined))
    deferNow("live probe sampling defers to Python");
}

function planProbe(bytes: Buffer, parsed: ParsedProbe, now: Now, nowIso: string): PlannedProbe {
  const text = decodeUtf8(bytes);
  const assets = admitAssetsMapping(text);
  if (hasApprovals(assets)) deferNow("approval refresh defers to Python");
  const rawP = assets.get("providers");
  const providers = Array.isArray(rawP) ? rawP.filter(isMap) : [];
  if (hasInvalidGroupValues(providers)) deferNow("invalid provider group values defer to Python");
  if (hasReadyFollowup(assets, providers)) deferNow("potentially ready followup defers to Python");
  checkTargets(assets, providers, parsed);
  const emits: string[] = [];
  const ctx: ProbeCtx = { now, nowIso, emits };
  let next = prepareAssetsLines(text, nowIso);
  for (const p of providers) {
    const pid = strOf(p, "id");
    if (has(pid)) next = clearProvider(next, p, pid, ctx);
  }
  const afterP = finalizeAssetsText(splitLines(text), next) ?? text;
  const afterF = stampFollowups(afterP, admitAssetsMapping(afterP), nowIso);
  const shown =
    parsed.full || emits.length <= CAP
      ? emits
      : [...emits.slice(0, CAP), `… ${emits.length - CAP} more (rerun with --full)`];
  return {
    bytes: afterF === text ? undefined : Buffer.from(afterF, "utf8"),
    lines: [...shown, "action: no provider was probed; run select to apply them"],
  };
}

function readPreflight(targetArg: string, ops: AssetsFileOps): Buffer {
  try {
    const snap = ops.readFile(resolveAssetsTarget(targetArg, ops));
    if (snap !== undefined) return snap.bytes;
  } catch {
    deferNow("assets target error");
  }
  deferNow("missing assets file defers to Python");
}

function txError(error: unknown, argv: readonly string[]): CommandResult {
  // Only the transform defers here, under lock K.
  if (deferralReason(error) !== undefined) return handled(1, [assetsChangedAction(argv)]);
  if (error instanceof Error && error.name === "AssetsContentionError")
    return handled(1, [(error as unknown as { actionLine: string }).actionLine]);
  if (error instanceof Error && error.name === "AssetsTargetError") deferNow(error.message);
  throw error;
}

function buildTxOptions(
  argv: readonly string[],
  durability: boolean,
  ops: AssetsFileOps,
  o: ProbeCommandOptions | undefined,
): AssetsTransactionOptions {
  const out: { -readonly [K in keyof AssetsTransactionOptions]: AssetsTransactionOptions[K] } = {
    argv: o?.rerunArgv ?? ["orch.py", "probe", ...argv],
    create: false,
    durability,
    ops: { ...ops },
  };
  if (o?.wait !== undefined) out.wait = o.wait;
  if (o?.nowMs !== undefined) out.nowMs = o.nowMs;
  if (o?.hooks !== undefined) out.hooks = o.hooks;
  return out;
}

/** Run native `probe` write path under lock K with preflight defer-before-lock. */
export function runProbeCommand(
  argv: readonly string[],
  options?: ProbeCommandOptions,
): CommandResult {
  return guarded(() => {
    const env = options?.env ?? process.env;
    if (detectHarness(env) === "codex") deferNow("codex harness defers to Python");
    const home = options?.home ?? env.HOME;
    if (home === undefined || home === "") deferNow("missing HOME");
    const parsed = parseProbeArgv(argv);
    const { iso: nowIso, now } = parseProbeNow(parsed.now, env);
    const ops: AssetsFileOps = { ...nodeAssetsFileOps(), ...options?.ops };
    assertNoFastTierConfig(env, home, ops);
    const targetArg = parsed.assets ?? assetsPath(env, home);
    const bytes = readPreflight(targetArg, ops);
    const durability =
      preference(admitAssetsMapping(decodeUtf8(bytes)), "daemon.durability") === "on";
    planProbe(bytes, parsed, now, nowIso);
    let planned: PlannedProbe | undefined;
    const txOptions = buildTxOptions(argv, durability, ops, options);
    try {
      editAssetsTransaction(
        targetArg,
        ({ bytes: fresh }) => (planned = planProbe(fresh, parsed, now, nowIso)).bytes,
        txOptions,
      );
    } catch (error) {
      return txError(error, txOptions.argv ?? []);
    }
    return handled(0, [...(planned?.lines ?? [])]);
  });
}
