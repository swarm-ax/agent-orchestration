// Native `followups` writer using K2a lock K and K2c line-editing primitives (#618 K4).
import * as fs from "node:fs";

import type { YamlMap, YamlValue } from "../../core/yaml.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { deferNow, guarded, handled, type CommandResult } from "../shared/result.ts";
import { resolvePoolId } from "./admit.ts";
import * as fa from "./followups-archive.ts";
import { editFollowups } from "./followups-edit.ts";
import { AssetsContentionError, AssetsTargetError } from "./lock.ts";
import { editAssetsTransaction, resolveAssetsTarget } from "./transaction.ts";

export type FollowupsOptions = {
  readonly home?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly nowIso?: () => string;
};
type Op = "add" | "done" | "restore" | "stale" | "expire" | "entry-only";
type Args = { vals: Map<string, string>; flags: Set<string>; op: Op };
type EditState = { affected: YamlMap[]; found: boolean; lines: string[] };

const VALID_KINDS = new Set(["ui-review", "preferred-review", "resume"]);
const SAFE_SH_RE = pythonRegex(String.raw`^[A-Za-z0-9_@%+=:,./-]+\Z`);
const OPS = new Set(["--add", "--stale", "--expire", "--done", "--restore"]);
const DEFER_FLAGS = new Set(
  "--idempotency-key --harness --full --due --available --rekey".split(" "),
);
const BOOL_FLAGS = new Set("--add --stale --expire --on-recovery".split(" "));
const VAL_FLAGS = new Set(
  "--assets --catalog --ledger --now --done --restore --entry --kind --ref --needs --after --plans-dir".split(
    " ",
  ),
);

class FollowupEditError extends Error {}
class RaceDeferError extends Error {}

const shQuote = (v: string) =>
  v === "" ? "''" : SAFE_SH_RE.test(v) ? v : `'${v.replaceAll("'", "'\"'\"'")}'`;

function sameEntry(a: YamlMap, b: YamlMap): boolean {
  const stripT = (m: YamlMap): YamlMap => {
    const out: YamlMap = new Map();
    for (const [k, v] of m) if (k !== "recorded_at" && k !== "seen_at") out.set(k, v);
    return out;
  };
  return fa.canonJson(stripT(a)) === fa.canonJson(stripT(b));
}

function isExpired(e: YamlMap, assets: YamlMap, nowMs: number): boolean {
  const p = assets.get("preferences");
  const f = p instanceof Map ? p.get("followups") : undefined;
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

function poolNeed(assets: YamlMap, need: string): string {
  const slash = need.toLowerCase().startsWith("provider:") ? need.indexOf("/", 9) : -1;
  return slash === -1
    ? need
    : `provider:${resolvePoolId(assets, need.slice(9, slash))}${need.slice(slash)}`;
}

function parseArgs(argv: readonly string[]): Args {
  if (argv[0] !== "followups") deferNow("not a followups command");
  const vals = new Map<string, string>();
  const flags = new Set<string>();
  const ops: string[] = [];
  for (let i = 1; i < argv.length; i++) {
    const tok = argv[i] ?? "";
    const eq = tok.indexOf("=");
    const flag = eq === -1 ? tok : tok.slice(0, eq);
    if (DEFER_FLAGS.has(flag)) deferNow(`${flag} needs Python`);
    if (BOOL_FLAGS.has(flag)) {
      if (eq !== -1) deferNow(`unexpected value for ${flag}`);
      flags.add(flag);
      if (OPS.has(flag)) ops.push(flag.slice(2));
    } else if (VAL_FLAGS.has(flag)) {
      const val = eq === -1 ? argv[++i] : tok.slice(eq + 1);
      if (val === undefined) deferNow(`missing value for ${flag}`);
      vals.set(flag, val);
      if (OPS.has(flag)) ops.push(flag.slice(2));
    } else deferNow(`unsupported flag ${flag}`);
  }
  if (ops.length > 1) deferNow("conflicting followups operations");
  if (ops.length === 0) {
    if (vals.has("--entry")) return { vals, flags, op: "entry-only" };
    deferNow("followups listing mode needs Python");
  }
  return { vals, flags, op: ops[0] as Op };
}

function editTx(
  path: string,
  nowIso: string,
  create: boolean,
  argv: readonly string[],
  mutate: (assets: YamlMap, fus: YamlValue[]) => void,
) {
  editAssetsTransaction(
    path,
    ({ bytes }) => {
      const res = editFollowups(bytes.toString("utf8"), nowIso, mutate);
      if (res.status === "defer") throw new RaceDeferError(res.reason);
      if (res.status === "error") throw new FollowupEditError(res.message);
      return res.changed ? Buffer.from(res.text, "utf8") : undefined;
    },
    { create, argv },
  );
}

function runAdd(args: Args, realPath: string, nowIso: string, argv: readonly string[]) {
  const kind = args.vals.get("--kind") ?? "ui-review";
  if (!VALID_KINDS.has(kind))
    return handled(1, [
      `error: invalid followup kind: ${kind} (expected ui-review|preferred-review|resume)`,
      "action: rerun followups --add with a valid --kind",
    ]);
  const needs = args.vals.get("--needs") ?? (kind === "resume" ? "any" : "ui-ux-review");
  const ref = args.vals.get("--ref");
  if (ref === undefined || ref === "")
    return handled(1, [
      "error: followups --add requires --ref",
      "action: rerun followups --add with --ref <item>",
    ]);
  const after = args.vals.get("--after");
  const base: YamlMap = new Map();
  base.set("kind", kind);
  base.set("ref", ref);
  base.set("needs", needs);
  if (after !== undefined && after !== "") base.set("after", after);
  if (kind === "resume" && args.flags.has("--on-recovery")) base.set("on_recovery", true);
  const st = { existed: false, scheduled: false };
  editTx(realPath, nowIso, true, argv, (assets, fus) => {
    stampUnseen(fus, nowIso);
    const item = fa.cloneMap(base);
    item.set("needs", poolNeed(assets, needs));
    const stamped = fa.cloneMap(item);
    stamped.set("recorded_at", nowIso);
    const idx = fus.findIndex((f) => f instanceof Map && fa.fkey(f) === fa.fkey(item));
    if (idx >= 0) {
      const prev = fus[idx] as YamlMap;
      st.existed = true;
      const same = sameEntry(prev, item);
      if (same && fa.dateMs(prev) !== undefined) st.scheduled = true;
      if (!same || prev.get("recorded_at") === undefined) fus[idx] = stamped;
    } else fus.push(stamped);
  });
  const at = after !== undefined && after !== "" ? `, after ${after}` : "";
  if (kind === "resume" && st.scheduled)
    return handled(0, [`followup already scheduled: [resume] ${ref} (needs ${needs}${at})`]);
  if (kind === "resume" && st.existed)
    return handled(0, [
      `followup updated: [resume] ${ref} (needs ${needs}${at}); reschedule its wakeup`,
    ]);
  return handled(0, [`followup recorded: [${kind}] ${ref} (needs ${needs}${at})`]);
}

function applyEdit(
  args: Args,
  assets: YamlMap,
  fus: YamlValue[],
  archivePath: string,
  nowIso: string,
  nowMs: number,
  argv: readonly string[],
  out: EditState,
) {
  if (args.op !== "done") stampUnseen(fus, nowIso);
  if (args.op === "restore") {
    const ref = args.vals.get("--restore");
    const latest = new Map<string, YamlMap>();
    for (const r of fa.readArchive(archivePath))
      if (r.followup.get("ref") === ref) latest.set(fa.fkey(r.followup), r.followup);
    out.found = latest.size > 0;
    const active = new Set<string>();
    for (const f of fus) if (f instanceof Map) active.add(fa.fkey(f));
    for (const [k, item] of latest) {
      if (active.has(k)) continue;
      const copy = fa.cloneMap(item);
      copy.delete("seen_at");
      copy.set("recorded_at", nowIso);
      out.affected.push(copy);
      fus.push(copy);
    }
  } else if (args.op === "done") {
    const src = args.vals.get("--done") ?? "";
    const picked = fus.find((f): f is YamlMap => f instanceof Map && f.get("ref") === src);
    if (picked !== undefined) out.affected = [picked];
  } else {
    out.affected = fus.filter((f): f is YamlMap => f instanceof Map && isExpired(f, assets, nowMs));
    if (args.op === "expire") fa.archiveFollowups(archivePath, out.affected, nowIso, argv);
  }
  if ((args.op === "done" || args.op === "expire") && out.affected.length > 0) {
    const gone = new Set<YamlValue>();
    for (const item of out.affected) gone.add(item);
    fus.splice(0, fus.length, ...fus.filter((f) => !gone.has(f)));
  }
}

function formatEdit(args: Args, out: EditState): CommandResult {
  const n = out.affected.length;
  if (args.op === "done")
    return handled(0, [`action: cleared ${n} followup(s) for ${args.vals.get("--done") ?? ""}`]);
  const lbl = args.op === "restore" ? "restored" : args.op === "stale" ? "stale" : "archived";
  for (const e of out.affected)
    out.lines.push(
      `${lbl}: [${fa.displayText(e.get("kind"), 30)}] ${fa.displayText(e.get("ref"), 120)}`,
    );
  const act =
    args.op === "restore"
      ? n > 0
        ? `restored ${n} follow-up(s)`
        : out.found
          ? "matching follow-ups are already active"
          : "no archived follow-up matches this ref"
      : args.op === "stale"
        ? n > 0
          ? "review the listed follow-ups; run orch.py followups --expire to archive stale entries"
          : "no stale follow-ups"
        : n > 0
          ? `archived ${n} follow-up(s); use orch.py followups --restore <ref> to recover an entry`
          : "no stale follow-ups to archive";
  return handled(0, [...out.lines, `action: ${act}`]);
}

function preflight(args: Args, realPath: string, ledgerPath: string, nowIso: string): boolean {
  let text: string | undefined;
  try {
    text = fs.readFileSync(realPath, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT")
      deferNow(`assets unreadable: ${(err as Error).message}`);
  }
  if (text === undefined) return false;
  const check = editFollowups(text, nowIso, (_assets, fus) => {
    if (args.op !== "done") return;
    const src = args.vals.get("--done") ?? "";
    if (fus.filter((f) => f instanceof Map && f.get("ref") === src).length > 1)
      deferNow("ambiguous followup ref needs Python");
    if (fs.existsSync(`${ledgerPath}.gates.json`)) deferNow("gate state update needs Python");
  });
  if (check.status === "defer") deferNow(check.reason);
  return true;
}

function formatWriteError(error: unknown, argv: readonly string[]): CommandResult {
  if (error instanceof AssetsContentionError) return handled(1, [error.actionLine]);
  if (error instanceof FollowupEditError) return handled(1, [`action: ${error.message}`]);
  if (error instanceof RaceDeferError)
    return handled(1, [
      `action: assets changed during write; rerun ${argv.map(shQuote).join(" ")}`,
    ]);
  return handled(1, [
    "action: check access and fix invalid YAML in the assets file or follow-up archive, then retry",
  ]);
}

function resolvePaths(args: Args, options?: FollowupsOptions) {
  const env = options?.env ?? process.env;
  const home = options?.home ?? env.HOME ?? ".";
  const expand = (p: string) =>
    p === "~" ? home : p.startsWith("~/") ? fa.joinPath(home, p.slice(2)) : p;
  const assetsPath = expand(
    args.vals.get("--assets") ??
      env.AGENT_ORCHESTRATION_ASSETS ??
      fa.joinPath(home, ".config/agent-orchestration/assets.yaml"),
  );
  const ledgerPath = expand(
    args.vals.get("--ledger") ?? fa.joinPath(fa.parentDir(assetsPath), "ledger.jsonl"),
  );
  try {
    return { realPath: resolveAssetsTarget(assetsPath), ledgerPath };
  } catch (error) {
    if (error instanceof AssetsTargetError) deferNow(error.message);
    throw error;
  }
}

export function runFollowups(argv: readonly string[], options?: FollowupsOptions): CommandResult {
  return guarded(() => {
    const args = parseArgs(argv);
    if (args.op === "entry-only") return handled(1, ["action: use --entry with --done or --rekey"]);
    if (args.op === "done" && args.vals.has("--entry")) deferNow("entry selector needs Python");
    const { realPath, ledgerPath } = resolvePaths(args, options);
    const nowIso = fa.fmtIso(
      args.vals.get("--now") ?? (options?.nowIso ?? (() => new Date().toISOString()))(),
    );
    const exists = preflight(args, realPath, ledgerPath, nowIso);
    try {
      if (args.op === "add") return runAdd(args, realPath, nowIso, argv);
      const archivePath = fa.followupArchivePath(realPath);
      const create = args.op === "restore" && fs.existsSync(archivePath);
      const out: EditState = { affected: [], found: false, lines: [] };
      const nowMs = fa.parseMs(nowIso) ?? Date.now();
      if (exists || create)
        editTx(realPath, nowIso, create, argv, (assets, fus) => {
          out.affected = [];
          out.found = false;
          applyEdit(args, assets, fus, archivePath, nowIso, nowMs, argv, out);
        });
      return formatEdit(args, out);
    } catch (error) {
      return formatWriteError(error, argv);
    }
  });
}
