// Native `followups` writer using K2a lock K and K2c line-editing primitives (#618 K4).
import * as fs from "node:fs";

import { preference } from "../../core/assets.ts";
import type { YamlMap, YamlValue } from "../../core/yaml.ts";
import { pythonRegex } from "../../parity/regex.ts";
import {
  deferralReason,
  deferNow,
  guarded,
  handled,
  type CommandResult,
} from "../shared/result.ts";
import { resolvePoolId } from "./admit.ts";
import * as fa from "./followups-archive.ts";
import { editFollowups } from "./followups-edit.ts";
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
type Op = "add" | "done" | "expire" | "entry-only";
type Args = { vals: Map<string, string>; flags: Set<string>; op: Op };
type RunState = {
  existed: boolean;
  scheduled: boolean;
  affected: YamlMap[];
  archiveBody: string | undefined;
  durability: boolean;
};
type Ctx = {
  args: Args;
  argv: readonly string[];
  realPath: string;
  archivePath: string;
  ledgerPath: string;
  nowIso: string;
  nowMs: number;
};

const VALID_KINDS = new Set(["ui-review", "preferred-review", "resume"]);
const SAFE_SH_RE = pythonRegex(String.raw`^[A-Za-z0-9_@%+=:,./-]+\Z`);
const OPS = new Set(["--add", "--expire", "--done"]);
const DEFER = " --idempotency-key --harness --full --due --available --rekey --stale --restore ";
const BOOL = " --add --expire --on-recovery ";
const VAL =
  " --assets --catalog --ledger --now --done --entry --kind --ref --needs --after --plans-dir ";

class FollowupEditError extends Error {}
const shQuote = (v: string) =>
  v === "" ? "''" : SAFE_SH_RE.test(v) ? v : `'${v.replaceAll("'", "'\"'\"'")}'`;
const newState = (): RunState => ({
  existed: false,
  scheduled: false,
  affected: [],
  archiveBody: undefined,
  durability: false,
});
const expandHome = (p: string, home: string) =>
  p === "~" ? home : p.startsWith("~/") ? joinPath(home, p.slice(2)) : p;
const joinPath = (d: string, n: string) =>
  `${d === "/" ? "" : d.endsWith("/") ? d.slice(0, -1) : d}/${n}`;

function isExpired(e: YamlMap, assets: YamlMap, nowMs: number): boolean {
  const prefs = assets.get("preferences");
  const f = prefs instanceof Map ? prefs.get("followups") : undefined;
  const raw = f instanceof Map ? f.get("expire_after_days") : undefined;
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
      : `provider:${resolvePoolId(assets, needs.slice(9, slash))}${needs.slice(slash)}`,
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
  const { args, archivePath, ledgerPath, nowIso, nowMs } = ctx;
  const st = newState();
  const res = editFollowups(text, nowIso, (assets, fus) => {
    if (assets.has("harnesses")) deferNow("harnesses overlay");
    const durability = preference(assets, "daemon.durability");
    if (durability !== undefined && durability !== "off" && durability !== "on")
      deferNow("unmodeled daemon.durability");
    st.durability = durability === "on";
    if (args.op === "add") {
      mutateAdd(args, assets, fus, nowIso, st);
      return;
    }
    if (args.op === "done") {
      if (fs.existsSync(`${ledgerPath}.gates.json`)) deferNow("gate state update needs Python");
      const src = args.vals.get("--done") ?? "";
      const matches = fus.filter((f): f is YamlMap => f instanceof Map && f.get("ref") === src);
      if (matches.length > 1) deferNow("ambiguous followup ref needs Python");
      if (matches[0] !== undefined) st.affected = [matches[0]];
    } else {
      stampUnseen(fus, nowIso);
      st.affected = fus.filter(
        (f): f is YamlMap => f instanceof Map && isExpired(f, assets, nowMs),
      );
      st.archiveBody = fa.buildArchiveBody(archivePath, st.affected, nowIso);
    }
    if (st.affected.length > 0) {
      const gone = new Set<YamlValue>();
      for (const item of st.affected) gone.add(item);
      fus.splice(0, fus.length, ...fus.filter((f) => !gone.has(f)));
    }
  });
  return { st, res };
}
function formatResult(args: Args, st: RunState): CommandResult {
  if (args.op === "add") {
    const kind = args.vals.get("--kind") ?? "ui-review";
    const needs = args.vals.get("--needs") ?? (kind === "resume" ? "any" : "ui-ux-review");
    const ref = args.vals.get("--ref") ?? "";
    const after = args.vals.get("--after") ?? "";
    const at = after !== "" ? `, after ${after}` : "";
    if (kind === "resume") {
      if (st.scheduled)
        return handled(0, [`followup already scheduled: [resume] ${ref} (needs ${needs}${at})`]);
      const msg = st.existed
        ? `followup updated: [resume] ${ref} (needs ${needs}${at}); reschedule its wakeup`
        : `followup recorded: [resume] ${ref} (needs ${needs}${at})`;
      return handled(0, [msg]);
    }
    return handled(0, [`followup recorded: [${kind}] ${ref} (needs ${needs})${at}`]);
  }
  const n = st.affected.length;
  if (args.op === "done")
    return handled(0, [`action: cleared ${n} followup(s) for ${args.vals.get("--done") ?? ""}`]);
  const lines = st.affected.map(
    (e) => `archived: [${fa.displayText(e.get("kind"), 30)}] ${fa.displayText(e.get("ref"), 120)}`,
  );
  const act =
    n > 0
      ? `archived ${n} follow-up(s); use orch.py followups --restore <ref> to recover an entry`
      : "no stale follow-ups to archive";
  return handled(0, [...lines, `action: ${act}`]);
}
function formatErr(error: unknown): CommandResult {
  if (error instanceof AssetsContentionError) return handled(1, [error.actionLine]);
  if (error instanceof FollowupEditError) return handled(1, [`action: ${error.message}`]);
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
  const { args, argv, realPath, archivePath } = ctx;
  const ops: AssetsFileOps = { ...nodeAssetsFileOps(), ...options?.ops };
  try {
    let st = newState();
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
    return formatResult(args, st);
  } catch (err) {
    if (deferralReason(err) !== undefined)
      return handled(1, [
        `action: assets changed during write; rerun ${argv.map(shQuote).join(" ")}`,
      ]);
    return formatErr(err);
  }
}
function execFollowups(argv: readonly string[], options?: FollowupsOptions): CommandResult {
  const args = parseArgs(argv);
  if (args.vals.has("--entry") && args.op !== "done")
    return handled(1, ["action: use --entry with --done or --rekey"]);
  if (args.op === "done" && args.vals.has("--entry")) deferNow("entry selector needs Python");
  if (args.op === "add" && (args.vals.get("--ref") ?? "") === "")
    return handled(1, [
      "error: followups --add requires --ref",
      "action: rerun followups --add with --ref <item>",
    ]);
  const { realPath, ledgerPath, archivePath } = readCtxPaths(args, options);
  const nowIso = fa.fmtIso(args.vals.get("--now") ?? options?.nowIso?.());
  const ctx: Ctx = {
    args,
    argv,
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
