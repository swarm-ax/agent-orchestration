// Native `followups` writer using K2a lock K and K2c line-editing primitives (#618 K4).
import * as fs from "node:fs";

import type { YamlMap, YamlValue } from "../../core/yaml.ts";
import { pythonRegex } from "../../parity/regex.ts";
import {
  deferralReason,
  deferNow,
  guarded,
  handled,
  type CommandResult,
} from "../shared/result.ts";
import {
  detectHarness,
  effectivePreference,
  formatOutcome,
  hasFloatExpireDays,
  isValidPolicyRef,
  resolveDoneOrRekey,
  resolvePoolIdForHarness,
} from "./followups-actions.ts";
import * as fa from "./followups-archive.ts";
import { editFollowups } from "./followups-edit.ts";
import { clearGateFollowups, precheckGateUpdate } from "./followups-gates.ts";
import { AssetsContentionError, AssetsTargetError } from "./lock.ts";
import {
  editAssetsTransaction,
  nodeAssetsFileOps,
  resolveAssetsTarget,
  type AssetsFileOps,
  type AssetsHooks,
} from "./transaction.ts";

export type FollowupsOptions = {
  readonly home?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly nowIso?: () => string;
  readonly ops?: Partial<AssetsFileOps>;
  readonly hooks?: AssetsHooks;
};
type Op = "add" | "done" | "rekey" | "expire" | "entry-only";
type Args = { vals: Map<string, string>; flags: Set<string>; op: Op };
type RunState = {
  existed: boolean;
  scheduled: boolean;
  affected: YamlMap[];
  rekeyed: [string, YamlMap][];
  gateRotate: number | undefined;
  archiveBody: string | undefined;
  durability: boolean;
  output: { exitCode: number; lines: string[] } | undefined;
};
type Ctx = {
  args: Args;
  argv: readonly string[];
  env: Readonly<Record<string, string | undefined>>;
  harness: string | undefined;
  realPath: string;
  archivePath: string;
  ledgerPath: string;
  nowIso: string;
  nowMs: number;
};

const VALID_KINDS = new Set(["ui-review", "preferred-review", "resume"]);
const SAFE_SH_RE = pythonRegex(String.raw`^[A-Za-z0-9_@%+=:,./-]+\Z`);
const OPS = new Set(["--add", "--expire", "--done", "--rekey"]);
const DEFER = " --idempotency-key --harness --full --due --available --stale --restore ";
const BOOL = " --add --expire --on-recovery ";
const VAL =
  " --assets --catalog --ledger --now --done --rekey --entry --kind --ref --needs --after --plans-dir ";

class FollowupEditError extends Error {
  readonly lines: readonly string[];
  constructor(message: string, lines: readonly string[] = []) {
    super(message);
    this.lines = lines;
  }
}
const shQuote = (v: string) =>
  v === "" ? "''" : SAFE_SH_RE.test(v) ? v : `'${v.replaceAll("'", "'\"'\"'")}'`;
const newState = (): RunState => ({
  existed: false,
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

function isExpired(
  e: YamlMap,
  assets: YamlMap,
  nowMs: number,
  harness: string | undefined,
): boolean {
  const raw = effectivePreference(assets, "followups.expire_after_days", harness);
  const days = typeof raw === "number" && Number.isInteger(raw) && raw >= 0 ? raw : 7;
  const stamp = fa.dateMs(e);
  return days > 0 && stamp !== undefined && (nowMs - stamp) / 1000 > days * 86_400;
}
function stampUnseen(fus: YamlValue[], nowIso: string): void {
  for (let i = 0; i < fus.length; i++) {
    const e = fus[i];
    if (e instanceof Map && fa.dateMs(e) === undefined) {
      const next = fa.cloneMap(e);
      next.set("seen_at", nowIso);
      fus[i] = next;
    }
  }
}
function stripTimes(m: YamlMap): YamlMap {
  const o: YamlMap = new Map();
  for (const [k, v] of m) if (k !== "recorded_at" && k !== "seen_at") o.set(k, v);
  return o;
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
  if (DEFER.includes(` ${flag} `)) deferNow(`${flag} needs Python`);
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
  if (flag === "--kind" && !VALID_KINDS.has(val)) deferNow("invalid --kind needs Python");
  if (flag === "--done" && val === "") deferNow("empty --done needs Python");
  if (flag === "--needs" && val === "") vals.delete(flag);
  else vals.set(flag, val);
  if (OPS.has(flag)) ops.push(flag.slice(2));
  return eq === -1 ? i + 1 : i;
}
function parseArgs(argv: readonly string[]): Args {
  if (argv[0] !== "followups") deferNow("not a followups command");
  const vals = new Map<string, string>();
  const flags = new Set<string>();
  const ops: string[] = [];
  for (let i = 1; i < argv.length; i++) i = readFlag(argv, i, vals, flags, ops);
  if (ops.length > 1) deferNow("conflicting followups operations");
  if (ops.length === 0) {
    if (vals.has("--entry")) return { vals, flags, op: "entry-only" };
    deferNow("listing mode needs Python");
  }
  return { vals, flags, op: ops[0] as Op };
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
    stampUnseen(fus, nowIso);
    if (!same || prev.get("recorded_at") === undefined) {
      const c = fa.cloneMap(item);
      c.set("recorded_at", nowIso);
      fus[idx] = c;
    }
    return;
  }
  stampUnseen(fus, nowIso);
  const c = fa.cloneMap(item);
  c.set("recorded_at", nowIso);
  fus.push(c);
}
function runTransform(ctx: Ctx, text: string) {
  const { args, archivePath, env, harness, ledgerPath, nowIso, nowMs } = ctx;
  const st = newState();
  const res = editFollowups(text, nowIso, (assets, fus) => {
    const durability = effectivePreference(assets, "daemon.durability", harness);
    if (durability !== undefined && durability !== "off" && durability !== "on")
      deferNow("unmodeled daemon.durability");
    st.durability = durability === "on";
    if (args.op === "add") {
      mutateAdd(args, assets, fus, nowIso, harness, st);
      st.output = formatOutcome(args.op, args.vals, st, fa.displayText, shQuote);
      return;
    }
    if (args.op === "done" || args.op === "rekey") {
      const done = resolveDoneOrRekey(args.op, args.vals, fus, shQuote);
      if (!done.ok) throw new FollowupEditError(done.message, done.lines);
      st.affected = done.affected;
      st.rekeyed = done.rekeyed;
      st.gateRotate = precheckGateUpdate(ledgerPath, text, assets, st.affected, env);
    } else {
      if (hasFloatExpireDays(text)) deferNow("float expire_after_days needs Python");
      stampUnseen(fus, nowIso);
      st.affected = fus.filter(
        (f): f is YamlMap => f instanceof Map && isExpired(f, assets, nowMs, harness),
      );
      st.archiveBody = fa.buildArchiveBody(archivePath, st.affected, nowIso);
    }
    if (args.op !== "rekey" && st.affected.length > 0) {
      const gone = new Set<YamlValue>();
      for (const item of st.affected) gone.add(item);
      fus.splice(0, fus.length, ...fus.filter((f) => !gone.has(f)));
    }
    st.output = formatOutcome(args.op, args.vals, st, fa.displayText, shQuote);
  });
  return { st, res };
}
function formatResult(args: Args, st: RunState, gateLines: readonly string[]): CommandResult {
  const out = formatOutcome(args.op, args.vals, st, fa.displayText, shQuote);
  return handled(out.exitCode, [...gateLines, ...out.lines]);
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
  const slash = assetsPath.lastIndexOf("/");
  const dir = slash <= 0 ? (assetsPath.startsWith("/") ? "/" : ".") : assetsPath.slice(0, slash);
  try {
    const realPath = resolveAssetsTarget(assetsPath);
    const ledgerPath = resolveAssetsTarget(
      expandHome(args.vals.get("--ledger") ?? joinPath(dir, "ledger.jsonl"), home),
    );
    return { realPath, ledgerPath, archivePath: fa.followupArchivePath(realPath) };
  } catch (err) {
    if (err instanceof AssetsTargetError) deferNow(err.message);
    throw err;
  }
}
function commitFollowups(
  ctx: Ctx,
  exists: boolean,
  durability: boolean,
  options?: FollowupsOptions,
): CommandResult {
  const { args, argv, env, ledgerPath, nowIso, realPath, archivePath } = ctx;
  const ops: AssetsFileOps = { ...nodeAssetsFileOps(), ...options?.ops };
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
    if (exists || args.op === "add")
      editAssetsTransaction(
        realPath,
        ({ bytes }) => {
          const run = runTransform(ctx, bytes.toString("utf8"));
          if (run.res.status === "defer") deferNow(run.res.reason);
          if (run.res.status === "error") throw new FollowupEditError(run.res.message);
          st = run.st;
          return run.res.changed ? Buffer.from(run.res.text, "utf8") : undefined;
        },
        { create: args.op === "add", argv, durability, ops, hooks },
      );
  } catch (err) {
    if (deferralReason(err) !== undefined)
      return handled(1, [
        `action: assets changed during write; rerun ${argv.map(shQuote).join(" ")}`,
      ]);
    return formatErr(err);
  }
  const gateLines: string[] = [];
  if ((args.op === "done" || args.op === "rekey") && st.gateRotate !== undefined) {
    const why = args.op === "rekey" ? "resolved-association" : "resolved-followups-done";
    clearGateFollowups(ledgerPath, st.affected, nowIso, why, env, st.gateRotate, gateLines);
  }
  return st.output !== undefined
    ? handled(st.output.exitCode, [...gateLines, ...st.output.lines])
    : formatResult(args, st, gateLines);
}
function validateArgs(args: Args): CommandResult | undefined {
  const rekeyVal = args.vals.get("--rekey");
  const hasEntryOp = (args.vals.get("--done") ?? "") !== "" || (rekeyVal ?? "") !== "";
  if (args.vals.has("--entry") && !hasEntryOp)
    return handled(1, ["action: use --entry with --done or --rekey"]);
  const target = args.vals.get("--ref") ?? "";
  if (
    rekeyVal !== undefined &&
    (rekeyVal.trim() === "" || target === "" || !isValidPolicyRef(target) || rekeyVal === target)
  )
    return handled(1, [
      "action: pass --rekey OLD_REF --ref NEW_REF with a distinct valid policy or forge ref",
    ]);
  if (args.op === "add" && target === "")
    return handled(1, [
      "error: followups --add requires --ref",
      "action: rerun followups --add with --ref <item>",
    ]);
  return undefined;
}
function execFollowups(argv: readonly string[], options?: FollowupsOptions): CommandResult {
  const args = parseArgs(argv);
  const bad = validateArgs(args);
  if (bad !== undefined) return bad;
  const env = options?.env ?? process.env;
  const { realPath, ledgerPath, archivePath } = readCtxPaths(args, options);
  const nowIso = fa.fmtIso(args.vals.get("--now") ?? options?.nowIso?.());
  const ctx: Ctx = {
    args,
    argv,
    env,
    harness: detectHarness(env),
    realPath,
    archivePath,
    ledgerPath,
    nowIso,
    nowMs: fa.parseMs(nowIso) ?? Date.now(),
  };
  let text: string | undefined;
  let durability = false;
  try {
    text = fs.readFileSync(realPath, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT")
      deferNow(`assets unreadable: ${(err as Error).message}`);
  }
  if (text !== undefined) {
    try {
      const dry = runTransform(ctx, text);
      if (dry.res.status === "defer") deferNow(dry.res.reason);
      durability = dry.st.durability;
    } catch (err) {
      if (deferralReason(err) !== undefined) throw err;
      return formatErr(err);
    }
  }
  return commitFollowups(ctx, text !== undefined, durability, options);
}
export function runFollowups(argv: readonly string[], options?: FollowupsOptions): CommandResult {
  return guarded(() => execFollowups(argv, options));
}
