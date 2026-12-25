// Native K5 `exhaust` assets writer and friction-signal ledger append (#618).
import { shellQuote } from "../../commands-dispatch/pycompat.ts";
import { preference, type YamlMap, type YamlValue } from "../../core/entry.ts";
import {
  deferralReason,
  deferNow,
  guarded,
  handled,
  type CommandResult,
} from "../shared/result.ts";
import { admitAssetsMapping, resolvePoolId } from "./admit.ts";
import * as L from "./exhaust-ledger.ts";
import * as M from "./exhaust-model.ts";
import * as R from "./exhaust-reset.ts";
import { AssetsContentionError, AssetsTargetError } from "./lock.ts";
import * as P from "./provider-edit.ts";
import { editAssetsTransaction, nodeAssetsFileOps, type AssetsFileOps } from "./transaction.ts";

export type ExhaustEnv = L.LedgerEnvIn;
export type ExhaustOptions = { ops?: Partial<AssetsFileOps> };
type Parsed = { p: string; m: string; vals: Map<string, string> };
type Plan =
  | { ok: false; lines: string[] }
  | { ok: true; fields: P.ProviderFields; clear: string[]; out: string; scope: string };

const ACT =
  "action: run select (or defer) with the exhausted model removed and follow its action: line";
const VF = new Set("--run-id --ledger --repo --assets --group --model --ref --now".split(" "));
const DF = new Set(
  "--idempotency-key --catalog --self --schedule --coordination --complexity --risk --available --role --implementer --ui --below-tier --full --help -h".split(
    " ",
  ),
);
const LOCK_K = ["status", "used_percent", "window", "windows", "exhausted_until", "resets_at"];
const str = (v: unknown) => (typeof v === "string" ? v : "");
const { maps, truthy, toFv } = M;
const okP = (fields: P.ProviderFields, clear: string[], out: string, scope: string): Plan => ({
  ok: true,
  fields,
  clear,
  out,
  scope,
});
const hasWin = (m: YamlMap) => truthy(m.get("window")) || maps(m.get("windows")).length > 0;
const isCarrier = (g: Map<string, P.YamlFieldValue>) =>
  g.get("exhausted_models") instanceof Map &&
  (g.get("exhausted_models") as Map<string, P.YamlFieldValue>).size > 0 &&
  LOCK_K.every((k) => !g.has(k));
const isAg = (p: YamlMap) =>
  p.get("policy") !== "avoid" &&
  (p.get("probe") instanceof Map && truthy((p.get("probe") as YamlMap).get("kind"))
    ? R.nk(str((p.get("probe") as YamlMap).get("kind"))) === "antigravity"
    : !truthy(p.get("pay_per_use")) && R.nk(str(p.get("id"))) === "antigravity");
const parts = (p: YamlMap | undefined) =>
  p !== undefined && (isAg(p) || maps(p.get("groups")).some(hasWin));

const BAD_EMPTY = new Set(["--group", "--run-id", "--model"]);

function parseFlag(
  argv: readonly string[],
  i: number,
  t: string,
  vals: Map<string, string>,
): number {
  const eq = t.indexOf("=");
  const k = eq >= 0 ? t.slice(0, eq) : t;
  if (DF.has(k)) deferNow(`arg ${k}`);
  if (!VF.has(k)) return t.startsWith("-") ? deferNow(`flag ${t}`) : -1;
  const v = eq >= 0 ? t.slice(eq + 1) : argv[i + 1];
  const bad = v === undefined || (eq < 0 && v.startsWith("-")) || v.includes("\ufffd");
  if (bad || vals.has(k) || (v === "" && BAD_EMPTY.has(k))) deferNow(`flag ${k}`);
  vals.set(k, v);
  return eq >= 0 ? i : i + 1;
}

function parseArgs(argv: readonly string[]): Parsed {
  const [vals, pos] = [new Map<string, string>(), [] as string[]];
  for (let i = 0; i < argv.length; i += 1) {
    const t = argv[i] ?? "";
    if (t.includes("\ufffd")) deferNow(`arg ${t}`);
    const next = parseFlag(argv, i, t, vals);
    if (next < 0) pos.push(t);
    else i = next;
  }
  const p = pos[0] ?? "";
  if (pos.length !== 2 || p === "" || p !== p.trim()) deferNow("exhaust args");
  return { p, m: pos[1] ?? "", vals };
}

const findGroup = (gs: YamlMap[], ga: string): number => {
  const [gn, low] = [R.nk(ga), ga.trim().toLowerCase()];
  const i = gs.findIndex((g) => !truthy(g.get("unprobed")) && R.nk(str(g.get("name"))) === gn);
  const j =
    i >= 0
      ? i
      : gs.findIndex(
          (g) => !truthy(g.get("unprobed")) && str(g.get("name")).toLowerCase().includes(low),
        );
  return j >= 0 ? j : deferNow("group lookup needs Python");
};

function bestGroup(gs: Map<string, P.YamlFieldValue>[]): Map<string, P.YamlFieldValue> | undefined {
  const obs = gs.filter((g) => !truthy(g.get("unprobed")));
  const pools = obs.filter((g) => !isCarrier(g));
  const rk = (g: Map<string, P.YamlFieldValue>): number[] => {
    const st = str(g.get("status") ?? "ok");
    const sr = st === "exhausted" ? 2 : st === "low" ? 1 : 0;
    const r = Date.parse(str(g.get("exhausted_until") ?? g.get("resets_at")));
    const ts = Number.isNaN(r) ? Infinity : r;
    const pc = typeof g.get("used_percent") === "number" ? (g.get("used_percent") as number) : 0;
    return sr === 2 ? [sr, ts, pc] : [sr, pc, ts];
  };
  return (pools.length > 0 ? pools : obs).sort((a, b) => {
    const [x, y] = [rk(a), rk(b)];
    return (x[0] ?? 0) - (y[0] ?? 0) || (x[1] ?? 0) - (y[1] ?? 0) || (x[2] ?? 0) - (y[2] ?? 0);
  })[0];
}

function summarizeGroup(
  p: YamlMap | undefined,
  cm: M.FvMap[],
  cf: P.YamlFieldValue[],
  out: string,
  scope: string,
  until: string,
): Plan {
  if (!parts(p)) return okP({ groups: cf }, [], out, scope);
  const best = bestGroup(cm);
  const st = str(best?.get("status")) || "ok";
  const f: Record<string, P.YamlFieldValue> = { status: st, groups: cf };
  const isEx = st === "exhausted";
  if (isEx) {
    const r = str(best?.get("exhausted_until")) || str(best?.get("resets_at")) || until;
    [f.exhausted_until, f.resets_at] = [r, r];
  }
  const clr = isEx ? ["status_note", "unparsed"] : ["exhausted_until", "status_note", "unparsed"];
  return okP(f, clr, out, scope);
}

function selectGroupTarget(
  ex: YamlMap[],
  p: YamlMap | undefined,
  cm: M.FvMap[],
  cf: P.YamlFieldValue[],
  ga: string | undefined,
  ma: string | undefined,
  cat: M.Catalog,
  info: M.ModelInfo,
  indiv: boolean,
): { tgt: M.FvMap; orig: YamlMap | undefined } | undefined {
  const idx =
    ga !== undefined ? findGroup(ex, ga) : ma !== undefined ? M.findModelGroup(ex, p, ma, cat) : -1;
  const matched = idx >= 0 ? cm[idx] : undefined;
  if (matched !== undefined) return { tgt: matched, orig: ex[idx] };
  if (ma !== undefined && ga === undefined && (indiv || !parts(p))) {
    const tgt: M.FvMap = new Map<string, P.YamlFieldValue>([
      ["name", info.cid],
      ["models", [info.cid]],
    ]);
    cm.push(tgt);
    cf.push(tgt);
    return { tgt, orig: undefined };
  }
  return undefined;
}

type GroupArgs = {
  p: YamlMap | undefined;
  prov: string;
  ga: string | undefined;
  ma: string | undefined;
  cat: M.Catalog;
  indiv: boolean;
  hit: R.ResetHit | undefined;
  now: R.Now;
  lagPref: YamlValue | undefined;
  untilIn: string;
  note: string;
  unp: string;
};

const planSeed = (g: GroupArgs, info: M.ModelInfo): Plan => {
  if (g.ma === undefined) deferNow("ungrouped --group seed needs Python");
  const gn = g.ga ?? (info.cid || "default");
  const seeded = M.makeSeedGroup(gn, info.cid, g.indiv, g.untilIn, g.note, g.hit === undefined);
  const out = `${g.prov} (${gn}): ${g.indiv ? "individually " : ""}exhausted until ${g.untilIn}${g.unp}`;
  return okP(
    { status: str(g.p?.get("status")) || "ok", groups: [seeded] },
    [],
    out,
    g.ga ?? info.cid,
  );
};

function planGroup(g: GroupArgs): Plan {
  const info = M.resolveModelInfo(g.cat, g.prov, g.ma);
  if (info.amb && g.ga === undefined)
    return {
      ok: false,
      lines: [
        "action: fix --model (ambiguous catalog model); pass an unambiguous model id or --group and rerun exhaust",
      ],
    };
  const ex = maps(g.p?.get("groups"));
  if (ex.length === 0) return planSeed(g, info);
  if (ex.some((e) => R.nonIso(str(e.get("exhausted_until") ?? e.get("resets_at")))))
    deferNow("non-offset reset");
  const [cm, cf]: [M.FvMap[], P.YamlFieldValue[]] = [[], []];
  for (const m of ex) {
    const c = toFv(m) as M.FvMap;
    cm.push(c);
    cf.push(c);
  }
  const picked = selectGroupTarget(ex, g.p, cm, cf, g.ga, g.ma, g.cat, info, g.indiv);
  if (picked === undefined)
    return {
      ok: false,
      lines: [
        `error: ${g.prov}: no matching quota group for ${g.ga ?? g.ma ?? ""}`,
        "action: rerun exhaust with a --group name or --model id listed in the provider's groups in assets.yaml",
      ],
    };
  if (g.indiv) {
    M.setIndividualLock(picked.tgt, info, g.untilIn);
    const gn = str(picked.tgt.get("name"));
    return okP(
      { groups: cf },
      [],
      `${g.prov} (${info.cid} in ${gn}): individually exhausted until ${g.untilIn}${g.unp}`,
      g.ga ?? info.cid,
    );
  }
  const until = M.confirmScopeWin(
    picked.orig,
    picked.tgt,
    g.hit,
    g.now,
    g.lagPref,
    g.untilIn,
  ).until;
  picked.tgt.set("status", "exhausted");
  picked.tgt.set("exhausted_until", until);
  picked.tgt.set("status_note", g.note);
  if (g.hit !== undefined) picked.tgt.delete("unparsed");
  else picked.tgt.set("unparsed", true);
  const gn = str(picked.tgt.get("name"));
  return summarizeGroup(
    g.p,
    cm,
    cf,
    `${g.prov} (${gn}): exhausted until ${until}${g.unp}`,
    g.ga !== undefined ? gn : info.cid,
    until,
  );
}

const fmtNote = (msg: string): string => {
  const ls = msg.split(R.SPLIT_RE);
  if (msg !== "" && ls.at(-1) === "") ls.pop();
  return Array.from(ls.join(" ").replaceAll('"', "'")).slice(0, 200).join("");
};

function buildPlan(assets: YamlMap, args: Parsed, now: R.Now, cat: M.Catalog): Plan {
  if (R.badModels(assets) || R.isCap(assets, args.m)) deferNow("assets/capacity needs Python");
  const key = R.nk(resolvePoolId(assets, args.p));
  const p = maps(assets.get("providers")).find((e) => R.nk(str(e.get("id"))) === key);
  if (p?.get("manual_reset") === true) deferNow("manual_reset provider");
  const [ga, ma, cg] = [args.vals.get("--group"), args.vals.get("--model"), maps(p?.get("groups"))];
  if (ga === undefined && ma === undefined && cg.length > 0 && parts(p))
    return {
      ok: false,
      lines: [
        `error: ${args.p}: quota is split into groups (${cg.map((g) => str(g.get("name"))).join(", ")}); pass --model <id> for the model that hit the limit (or --group <name>) so the other groups stay usable`,
        "action: rerun exhaust with --model <id> (or --group <name>)",
      ],
    };
  const hit = R.parseReset(args.m, now, preference(assets, "quota_reset_timezone"));
  const untilIn = hit?.ts ?? R.fmtOff(now.ms + 3_600_000, now.off);
  const [note, unp] = [fmtNote(args.m), hit === undefined ? " (unparsed, +1h default)" : ""];
  const lagPref = preference(assets, "relative_reset_lag_minutes");
  const indiv = ma !== undefined && ga === undefined && R.INDIV_RE.test(args.m);
  if (ga !== undefined || ma !== undefined)
    return planGroup({
      p,
      prov: args.p,
      ga,
      ma,
      cat,
      indiv,
      hit,
      now,
      lagPref,
      untilIn,
      note,
      unp,
    });
  const win = M.confirmScopeWin(p, undefined, hit, now, lagPref, untilIn);
  const f: Record<string, P.YamlFieldValue> = {
    status: "exhausted",
    exhausted_until: win.until,
    status_note: `"${note}"`,
    ...(win.windows !== undefined ? { windows: win.windows } : {}),
    ...(hit === undefined ? { unparsed: "true" } : {}),
  };
  return okP(
    f,
    hit === undefined ? [] : ["unparsed"],
    `${args.p}: exhausted until ${win.until}${unp}`,
    "provider",
  );
}

const runMeta = (
  given: string | undefined,
  env: ExhaustEnv,
  ap: string,
  a: YamlMap,
): [string, boolean] => {
  if (given !== undefined) return [given, false];
  const h = R.openThread({ ...env, assetsPath: ap }).harness;
  const tid =
    (h === "t3"
      ? env.env.T3CODE_THREAD_ID
      : h === "codex"
        ? env.env.CODEX_THREAD_ID
        : ""
    )?.trim() ?? "";
  if (R.badTid(tid, preference(a, "board.thread_id_max_chars"))) deferNow("invalid thread id");
  return tid !== "" ? [tid, false] : [L.freshRunId(), true];
};

/** Run native `exhaust` with defer-before-lock, under-lock replan, and Check #62 safety. */
export function runExhaust(
  argv: readonly string[],
  env: ExhaustEnv,
  opts?: ExhaustOptions,
): CommandResult {
  return guarded(() => {
    const args = parseArgs(argv);
    const rawNow = args.vals.get("--now");
    if (rawNow === undefined && env.env.TZ !== process.env.TZ) deferNow("TZ mismatch");
    const ts = rawNow === undefined ? R.localStamp(env.now?.() ?? new Date()) : R.flagStamp(rawNow);
    const [now, ap] = [
      { ts, ms: Date.parse(ts), off: R.offMin(ts.slice(19)) },
      R.resolve(env.cwd, args.vals.get("--assets") ?? env.assetsPath),
    ];
    const preLines = P.prepareAssetsLines(L.readPre(ap), now.ts);
    const preAssets = admitAssetsMapping(preLines.join("\n"));
    const cat: M.Catalog =
      args.vals.get("--model") !== undefined ? M.loadExhaustCatalog(ap) : new Map([["models", []]]);
    const prePlan = buildPlan(preAssets, args, now, cat);
    if (!prePlan.ok) return handled(1, prePlan.lines);
    P.editProviderLines(preLines, args.p, prePlan.fields, now.ts, prePlan.clear);
    const [runId, gen] = runMeta(args.vals.get("--run-id"), env, ap, preAssets);
    const e2 = { ...env, assetsPath: ap, durable: env.durable !== false };
    const ledger = L.prepareLedger(e2, args.vals, now.ts, runId);
    const st: { plan: Plan; pool: string } = {
      plan: prePlan,
      pool: resolvePoolId(preAssets, args.p),
    };
    const tx = (snap: { bytes: Buffer; exists: boolean }): Buffer | undefined => {
      const ls = P.prepareAssetsLines(
        snap.exists ? snap.bytes.toString("utf8") : undefined,
        now.ts,
      );
      const fresh = admitAssetsMapping(ls.join("\n"));
      const fp = buildPlan(fresh, args, now, cat);
      [st.plan, st.pool] = [fp, resolvePoolId(fresh, args.p)];
      if (!fp.ok) return undefined;
      const body = P.finalizeAssetsText(
        ls,
        P.editProviderLines(ls, args.p, fp.fields, now.ts, fp.clear),
      );
      return body === undefined ? undefined : Buffer.from(body, "utf8");
    };
    const rerunArgv = ["orch.py", "exhaust", ...argv];
    const txOpts = {
      argv: rerunArgv,
      create: true,
      durability: preference(preAssets, "daemon.durability") === "on",
      ops: { ...nodeAssetsFileOps(), ...opts?.ops },
    };
    try {
      editAssetsTransaction(ap, tx, txOpts);
    } catch (e) {
      if (e instanceof AssetsContentionError) return handled(1, [e.actionLine]);
      if (deferralReason(e) !== undefined)
        return handled(1, [
          `action: assets changed during write; rerun ${rerunArgv.map(shellQuote).join(" ")}`,
        ]);
      if (e instanceof AssetsTargetError) deferNow(e.message);
      throw e;
    }
    if (!st.plan.ok) return handled(1, st.plan.lines);
    const out = [st.plan.out];
    L.writeLedgerNote(ledger, `quota:${R.sigTok(st.pool)}:${R.sigTok(st.plan.scope)}`, out);
    if (gen) out.push(`run-id: ${runId}`);
    return handled(0, [...out, ACT]);
  });
}
