// Native `followups` writer using K2a lock K and K2c line-editing primitives (#618 K4).
import type { YamlMap, YamlValue } from "../../core/yaml.ts";
import {
  deferralReason,
  deferNow,
  guarded,
  handled,
  type CommandResult,
} from "../shared/result.ts";
import {
  effectivePreference,
  formatOutcome,
  hasFloatExpireDays,
  resolveDoneOrRekey,
  resolvePoolIdForHarness,
  validateArgs,
} from "./followups-actions.ts";
import * as fa from "./followups-archive.ts";
import { editFollowups } from "./followups-edit.ts";
import { clearGateFollowups, precheckGateUpdate } from "./followups-gates.ts";
import { cleanRefArgs, readDiscovery, refAdvisory } from "./followups-input.ts";
import * as listing from "./followups-read.ts";
import { AssetsContentionError, AssetsTargetError } from "./lock.ts";
import {
  editAssetsTransaction,
  nodeAssetsFileOps,
  resolveAssetsTarget,
  type AssetsFileOps,
  type AssetsHooks,
} from "./transaction.ts";

export type FollowupsOptions = {
  readonly cwd?: string;
  readonly home?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly nowIso?: () => string;
  readonly ops?: Partial<AssetsFileOps>;
  readonly hooks?: AssetsHooks;
};
type Op = "add" | "done" | "rekey" | "expire" | "stale" | "restore" | "list";
type Args = { vals: Map<string, string>; flags: Set<string>; op: Op };
type RunState = {
  existed: boolean;
  restored: boolean;
  observed: boolean;
  scheduled: boolean;
  affected: YamlMap[];
  rekeyed: [string, YamlMap][];
  gateRotate: number | undefined;
  archiveBody: string | undefined;
  durability: boolean;
  output: { exitCode: number; lines: string[] } | undefined;
};
type Ctx = listing.ListingContext & {
  args: Args;
  argv: readonly string[];
  env: Readonly<Record<string, string | undefined>>;
  realPath: string;
  archivePath: string;
  ledgerPath: string;
};
const VALID_KINDS = new Set(["ui-review", "preferred-review", "resume"]);
const OPS = new Set(["--add", "--expire", "--done", "--rekey", "--stale", "--restore"]);
const BOOL = " --add --expire --on-recovery --due --full --stale ";
const VAL =
  " --assets --catalog --ledger --now --done --rekey --entry --kind --ref --needs --after --plans-dir --available --restore ";

class FollowupEditError extends Error {
  readonly lines: readonly string[];
  constructor(message: string, lines: readonly string[] = []) {
    super(message);
    this.lines = lines;
  }
}
const newState = (): RunState => ({
  existed: false,
  restored: false,
  observed: false,
  scheduled: false,
  affected: [],
  rekeyed: [],
  gateRotate: undefined,
  archiveBody: undefined,
  durability: false,
  output: undefined,
});
const expandHome = (p: string, home: string) =>
  p === "~" ? home : p.startsWith("~/") ? joinPath(home, p.slice(2)) : p;
const joinPath = (d: string, n: string) =>
  `${d === "/" ? "" : d.endsWith("/") ? d.slice(0, -1) : d}/${n}`;
function stripTimes(m: YamlMap): YamlMap {
  const o: YamlMap = new Map();
  for (const [k, v] of Array.from(m)) if (k !== "recorded_at" && k !== "seen_at") o.set(k, v);
  return o;
}
function validateFlagValue(flag: string, val: string): void {
  if (["--assets", "--catalog", "--ledger"].includes(flag) && val.trim() === "")
    deferNow("empty path option needs Python");
  if (flag === "--kind" && !VALID_KINDS.has(val)) deferNow("invalid --kind needs Python");
}
function readFlag(
  argv: readonly string[],
  i: number,
  vals: Map<string, string>,
  flags: Set<string>,
  ops: string[],
): number {
  const tok = argv[i] ?? "";
  const eq = tok.indexOf("=");
  const flag = eq === -1 ? tok : tok.slice(0, eq);
  if (BOOL.includes(` ${flag} `)) {
    if (eq !== -1) deferNow(`unexpected value for ${flag}`);
    flags.add(flag);
    if (OPS.has(flag)) ops.push(flag.slice(2));
    return i;
  }
  if (!VAL.includes(` ${flag} `)) deferNow(`unsupported flag ${flag}`);
  const val = eq === -1 ? argv[i + 1] : tok.slice(eq + 1);
  if (val === undefined || (eq === -1 && val.startsWith("-")))
    deferNow(`option value needs Python: ${flag}`);
  validateFlagValue(flag, val);
  if (flag === "--needs" && val === "") vals.delete(flag);
  else vals.set(flag, val);
  if (OPS.has(flag)) ops.push(flag.slice(2));
  return eq === -1 ? i + 1 : i;
}
function parseArgs(argv: readonly string[]): Args {
  const unknown: string[] = [];
  const vals = new Map<string, string>();
  const flags = new Set<string>();
  const ops: string[] = [];
  for (let i = 1; i < argv.length; i++) {
    const tok = argv[i] ?? "";
    const flag = tok.split("=")[0] ?? "";
    if (["--archive", "--all", "--provider"].includes(flag)) {
      unknown.push(tok);
      while (argv[i + 1] !== undefined && argv[i + 1]?.startsWith("-") === false)
        unknown.push(argv[++i] ?? "");
    } else i = readFlag(argv, i, vals, flags, ops);
  }
  if (new Set(ops).size > 1) deferNow("conflicting followups operations");
  if (unknown.length) listing.rejectUnknown(unknown);
  const op = (ops[0] ?? "list") as Op;
  if ((op === "done" || op === "restore") && vals.get(`--${op}`) === "")
    deferNow("empty followup selector needs Python");
  return { vals, flags, op };
}
function mutateAdd(
  args: Args,
  assets: YamlMap,
  fus: YamlValue[],
  nowIso: string,
  harness: string | undefined,
  st: RunState,
): void {
  const kind = args.vals.get("--kind") ?? "ui-review";
  const needs = args.vals.get("--needs") ?? (kind === "resume" ? "any" : "ui-ux-review");
  const after = args.vals.get("--after") ?? "";
  const item: YamlMap = new Map();
  item.set("kind", kind);
  item.set("ref", args.vals.get("--ref") ?? "");
  const slash = needs.toLowerCase().startsWith("provider:") ? needs.indexOf("/", 9) : -1;
  item.set(
    "needs",
    slash === -1
      ? needs
      : `provider:${resolvePoolIdForHarness(assets, needs.slice(9, slash), harness)}${needs.slice(slash)}`,
  );
  if (after !== "") item.set("after", after);
  if (kind === "resume" && args.flags.has("--on-recovery")) item.set("on_recovery", true);
  const idx = fus.findIndex((f) => f instanceof Map && fa.fkey(f) === fa.fkey(item));
  if (idx >= 0) {
    const prev = fus[idx] as YamlMap;
    st.existed = true;
    const same = fa.canonJson(stripTimes(prev)) === fa.canonJson(stripTimes(item));
    if (kind === "resume" && same && fa.dateMs(prev) !== undefined) {
      st.scheduled = true;
      return;
    }
    listing.stampUnseen(fus, nowIso);
    if (!same || prev.get("recorded_at") === undefined) {
      const c = fa.cloneMap(item);
      c.set("recorded_at", nowIso);
      fus[idx] = c;
    }
    return;
  }
  listing.stampUnseen(fus, nowIso);
  const c = fa.cloneMap(item);
  c.set("recorded_at", nowIso);
  fus.push(c);
}
function outcome(args: Args, { scheduled, existed, affected, restored, rekeyed }: RunState) {
  return formatOutcome(
    args.op,
    args.vals,
    { scheduled, existed, affected, restored, rekeyed },
    args.flags,
    listing.shQuote,
  );
}

function runTransform(ctx: Ctx, text: string) {
  if (ctx.args.op === "list") listing.rejectFlowListing(text);
  const { args, archivePath, env, harness, ledgerPath, nowIso, nowMs } = ctx;
  const st = newState();
  const res = editFollowups(text, nowIso, (assets, fus) => {
    const durability = effectivePreference(assets, "daemon.durability", harness);
    if (durability !== undefined && durability !== "off" && durability !== "on")
      deferNow("unmodeled daemon.durability");
    st.durability = durability === "on";
    if (args.op === "add") {
      mutateAdd(args, assets, fus, nowIso, harness, st);
      return;
    }
    if (args.op === "done" || args.op === "rekey") {
      const done = resolveDoneOrRekey(args.op, args.vals, fus, listing.shQuote);
      if (!done.ok) throw new FollowupEditError(done.message, done.lines);
      st.affected = done.affected;
      st.rekeyed = done.rekeyed;
      st.gateRotate = precheckGateUpdate(ledgerPath, text, assets, st.affected, env);
    } else if (args.op === "restore") {
      listing.stampUnseen(fus, nowIso);
      const ref = args.vals.get("--restore") ?? "";
      const restored = fa.restoreEntries(archivePath, fus, ref, nowIso);
      st.restored = restored.found;
      st.affected = restored.entries;
      fus.push(...st.affected);
    } else {
      if (hasFloatExpireDays(text)) deferNow("float expire_after_days needs Python");
      st.observed = listing.stampUnseen(fus, nowIso);
      const isListing = args.op === "list";
      st.affected = fus.filter(
        (f): f is YamlMap =>
          f instanceof Map && listing.isExpired(f, assets, nowMs, harness) !== isListing,
      );
      if (isListing) {
        st.output = { exitCode: 0, lines: listing.listFollowups(assets, st.affected, ctx) };
        return;
      }
      if (args.op === "expire")
        st.archiveBody = fa.buildArchiveBody(archivePath, st.affected, nowIso);
    }
    if ((args.op === "done" || args.op === "expire") && st.affected.length > 0) {
      const gone = new Set<YamlValue>();
      for (const item of st.affected) gone.add(item);
      fus.splice(0, fus.length, ...fus.filter((f) => !gone.has(f)));
    }
    st.output = outcome(args, st);
  });
  return { st, res };
}
function formatErr(error: unknown): CommandResult {
  if (error instanceof AssetsContentionError) return handled(1, [error.actionLine]);
  if (error instanceof FollowupEditError)
    return handled(1, [...error.lines, `action: ${error.message}`]);
  return handled(1, [
    "action: check access and fix invalid YAML in the assets file or follow-up archive, then retry",
  ]);
}
function readCtxPaths(args: Args, options?: FollowupsOptions) {
  const env = options?.env ?? process.env;
  const home = options?.home ?? env.HOME ?? ".";
  const assetsPath = expandHome(
    args.vals.get("--assets") ??
      env.AGENT_ORCHESTRATION_ASSETS ??
      joinPath(home, ".config/agent-orchestration/assets.yaml"),
    home,
  );
  const plansArg = args.vals.get("--plans-dir") ?? "";
  const slash = assetsPath.lastIndexOf("/");
  const dir = slash <= 0 ? (assetsPath.startsWith("/") ? "/" : ".") : assetsPath.slice(0, slash);
  try {
    const realPath = resolveAssetsTarget(assetsPath);
    const ledgerPath = resolveAssetsTarget(
      expandHome(args.vals.get("--ledger") ?? joinPath(dir, "ledger.jsonl"), home),
    );
    const archivePath = fa.followupArchivePath(realPath);
    const plans = expandHome(plansArg === "" ? joinPath(dir, "plans") : plansArg, home);
    const catalog = expandHome(args.vals.get("--catalog") ?? "", home);
    return { assetsPath, realPath, ledgerPath, archivePath, plans, catalog };
  } catch (err) {
    if (err instanceof AssetsTargetError) deferNow(err.message);
    throw err;
  }
}
function commitFollowups(
  ctx: Ctx,
  exists: boolean,
  create: boolean,
  dry: RunState,
  options?: FollowupsOptions,
): CommandResult {
  const { args, argv, env, ledgerPath, nowIso, realPath, archivePath } = ctx;
  const ops: AssetsFileOps = { ...nodeAssetsFileOps(), ...options?.ops };
  const { durability } = dry;
  let st = newState();
  try {
    // The archive is written once the assets snapshot is verified, so a retried attempt wrote nothing.
    const hooks: AssetsHooks = {
      ...options?.hooks,
      afterCheck: (check) => {
        options?.hooks?.afterCheck?.(check);
        if (st.archiveBody !== undefined)
          fa.writeArchive(archivePath, st.archiveBody, ops, durability);
      },
    };
    if (exists || create)
      editAssetsTransaction(
        realPath,
        ({ bytes }) => {
          const run = runTransform(ctx, bytes.toString("utf8"));
          if (run.res.status === "defer") deferNow(run.res.reason);
          if (run.res.status === "error") throw new FollowupEditError(run.res.message);
          st = run.st;
          return run.res.changed ? Buffer.from(run.res.text, "utf8") : undefined;
        },
        { create, argv, durability, ops, hooks },
      );
  } catch (err) {
    if (deferralReason(err) !== undefined)
      return handled(1, [
        `action: assets changed during write; rerun ${argv.map(listing.shQuote).join(" ")}`,
      ]);
    if (
      args.op === "list" &&
      dry.output &&
      (err instanceof AssetsTargetError ||
        typeof (err as NodeJS.ErrnoException | null)?.code === "string")
    )
      return handled(0, [fa.observationNote, ...dry.output.lines]);
    return formatErr(err);
  }
  const gateLines: string[] = [];
  if ((args.op === "done" || args.op === "rekey") && st.gateRotate !== undefined) {
    const why = args.op === "rekey" ? "resolved-association" : "resolved-followups-done";
    clearGateFollowups(ledgerPath, st.affected, nowIso, why, env, st.gateRotate, gateLines);
  }
  const out = st.output ?? outcome(args, st);
  return handled(out.exitCode, [...gateLines, ...out.lines]);
}
function execFollowups(
  args: Args,
  argv: readonly string[],
  options?: FollowupsOptions,
): CommandResult {
  const env = options?.env ?? process.env;
  const discovery = readDiscovery(args.vals.get("--available"), env, options?.cwd ?? process.cwd());
  const bad = validateArgs(args);
  if (bad !== undefined) return bad;
  const paths = readCtxPaths(args, options);
  const clock = fa.followupClock(args.vals.get("--now") ?? options?.nowIso?.());
  const ctx: Ctx = {
    args,
    argv,
    env,
    ...discovery,
    ...paths,
    ...clock,
  };
  const create =
    args.op === "add" || (args.op === "restore" && fa.archiveExists(paths.archivePath));
  return prepareFollowups(ctx, fa.readAssetsText(paths.realPath), create, options);
}
function prepareFollowups(
  ctx: Ctx,
  text: string | undefined,
  create: boolean,
  options?: FollowupsOptions,
): CommandResult {
  const { op } = ctx.args;
  if (text === undefined && !create && op !== "list")
    return commitFollowups(ctx, false, false, newState(), options);
  try {
    const dry = runTransform(ctx, text ?? "");
    if (dry.res.status === "defer") deferNow(dry.res.reason);
    if (dry.res.status === "error") {
      if (op === "list") deferNow(dry.res.message);
      throw new FollowupEditError(dry.res.message);
    }
    if (op === "list" && !dry.st.observed && dry.st.output)
      return handled(dry.st.output.exitCode, dry.st.output.lines);
    return commitFollowups(ctx, text !== undefined, create, dry.st, options);
  } catch (err) {
    if (op === "list" || deferralReason(err) !== undefined) throw err;
    return formatErr(err);
  }
}
export function runFollowups(argv: readonly string[], options?: FollowupsOptions): CommandResult {
  return guarded(() => {
    if (argv[0] !== "followups") deferNow("not a followups command");
    const safe = cleanRefArgs(argv);
    const result = guarded(() => execFollowups(parseArgs(safe.argv), safe.argv, options));
    return safe.changed && result.status === "handled"
      ? { ...result, stderr: refAdvisory + result.stderr }
      : result;
  });
}
