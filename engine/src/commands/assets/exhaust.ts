import { preference, type YamlMap, type YamlValue } from "../../core/entry.ts";
import {
  deferralReason,
  finish,
  deferNow,
  guarded,
  handled,
  type CommandResult,
} from "../shared/result.ts";
import {
  admitExhaustPre,
  editExhaustLines,
  exhaustHarness,
  exhaustReader,
  capacityRedirect,
  overlayGuardKey,
  redirect,
  selectionFlags,
  validateSelection,
  expandAvailable,
  prepareExhaustLines,
  parseExhaustArgs,
  resolvePoolId,
  restoreSamples,
  shellQuote,
  type ExhaustArgs,
} from "./exhaust-assets.ts";
import { runCapacity } from "./exhaust-capacity.ts";
import * as L from "./exhaust-ledger.ts";
import * as M from "./exhaust-model.ts";
import * as R from "./exhaust-reset.ts";
import { AssetsContentionError, AssetsTargetError } from "./lock.ts";
import * as P from "./provider-edit.ts";
import { editAssetsTransaction, nodeAssetsFileOps, type AssetsFileOps } from "./transaction.ts";
export type ExhaustEnv = L.LedgerEnvIn;
export type ExhaustOptions = { ops?: Partial<AssetsFileOps> };
type Plan =
  | { ok: false; lines: string[] }
  | { ok: true; fields: P.ProviderFields; clear: string[]; out: string; scope: string };
const ACT =
  "action: run select (or defer) with the exhausted model removed and follow its action: line";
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

const findGroup = (gs: YamlMap[], ga: string): number => {
  const [gn, low] = [R.nk(ga), ga.trim().toLowerCase()];
  const i = gs.findIndex((g) => !truthy(g.get("unprobed")) && R.nk(str(g.get("name"))) === gn);
  const j =
    i >= 0
      ? i
      : gs.findIndex(
          (g) => !truthy(g.get("unprobed")) && str(g.get("name")).toLowerCase().includes(low),
        );
  return j;
};

function bestGroup(gs: M.FvMap[], now: R.Now): Map<string, P.YamlFieldValue> | undefined {
  const obs = gs.filter((g) => !truthy(g.get("unprobed")));
  const pools = obs.filter((g) => !isCarrier(g));
  const rk = (g: Map<string, P.YamlFieldValue>): number[] => {
    const st = str(g.get("status") ?? "ok");
    const sr = st === "exhausted" ? 2 : st === "low" ? 1 : 0;
    const ts =
      R.parseWinTime(str(g.get("exhausted_until")) || str(g.get("resets_at")), now)?.ms ?? Infinity;
    const pc = Number(g.get("used_percent") ?? 0);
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
  out: string,
  scope: string,
  until: string,
  now: R.Now,
): Plan {
  if (!parts(p)) return okP({ groups: cm.map((entry): P.YamlFieldValue => entry) }, [], out, scope);
  const best = bestGroup(cm, now);
  const st = str(best?.get("status")) || "ok";
  const f: Record<string, P.YamlFieldValue> = {
    status: st,
    groups: cm.map((entry): P.YamlFieldValue => entry),
  };
  const isEx = st === "exhausted";
  if (isEx) {
    const r = str(best?.get("exhausted_until")) || str(best?.get("resets_at")) || until;
    [f.exhausted_until, f.resets_at] = [r, r];
  }
  const clr = isEx ? ["status_note", "unparsed"] : ["exhausted_until", "status_note", "unparsed"];
  return okP(f, clr, out, scope);
}

function selectGroupTarget(ex: YamlMap[], cm: M.FvMap[], g: GroupArgs, cid: string) {
  const { p, ga, ma, cat, indiv } = g;
  const idx = ga === undefined ? -1 : findGroup(ex, ga);
  const model = ga ?? ma ?? "";
  const found = idx >= 0 ? idx : M.findModelGroup(ex, p, model, cat, ga === undefined);
  const matched = cm[found];
  if (matched !== undefined) return { tgt: matched, orig: ex[found] };
  if (ma !== undefined && ga === undefined && (indiv || !parts(p))) {
    const tgt: M.FvMap = new Map<string, P.YamlFieldValue>([
      ["name", cid],
      ["models", [cid]],
    ]);
    cm.push(tgt);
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
  const cm = ex.map((m) => toFv(m) as M.FvMap);
  const picked = selectGroupTarget(ex, cm, g, info.cid);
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
      { groups: cm.map((entry): P.YamlFieldValue => entry) },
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
    `${g.prov} (${gn}): exhausted until ${until}${g.unp}`,
    g.ga !== undefined ? gn : info.cid,
    until,
    g.now,
  );
}

const fmtNote = (msg: string): string => {
  const ls = msg.split(R.SPLIT_RE);
  if (msg !== "" && ls.at(-1) === "") ls.pop();
  return Array.from(ls.join(" ").replaceAll('"', "'")).slice(0, 200).join("");
};

function providerOf(assets: YamlMap, provider: string): YamlMap | undefined {
  const key = R.nk(resolvePoolId(assets, provider));
  return maps(assets.get("providers")).find((entry) => R.nk(str(entry.get("id"))) === key);
}

function buildPlan(assets: YamlMap, args: ExhaustArgs, now: R.Now, cat: M.Catalog): Plan {
  if (R.isCap(assets, args.m)) deferNow("capacity classification changed");
  const p = providerOf(assets, args.p);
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

function prepareExhaust(argv: readonly string[], env: ExhaustEnv) {
  const args = parseExhaustArgs(argv);
  const caps = expandAvailable(args.vals, env);
  const [harness, admit] = [exhaustHarness(env.env, caps), exhaustReader(env.env, caps)];
  const rawNow = args.vals.get("--now");
  if (rawNow === undefined && env.env.TZ !== process.env.TZ) deferNow("TZ mismatch");
  const ts = rawNow === undefined ? R.localStamp(env.now?.() ?? new Date()) : R.flagStamp(rawNow);
  const [now, ap] = [
    { ts, ms: Date.parse(ts), off: R.offMin(ts.slice(19)) },
    R.resolve(env.cwd, args.vals.get("--assets") ?? env.assetsPath),
  ];
  const invalid = validateSelection(args.vals);
  if (invalid !== undefined) finish(handled(1, invalid));
  const [original, selecting] = [L.readPre(ap), selectionFlags(args.vals)];
  const catalog = args.vals.get("--catalog") ?? "";
  const loadCatalog = () =>
    M.loadExhaustCatalog(ap, catalog ? R.resolve(env.cwd, catalog) : undefined);
  const pre = admitExhaustPre(
    original,
    () => admit(prepareExhaustLines(original, now.ts)),
    harness,
    args.m,
    args.p,
    selecting,
    args.vals,
    loadCatalog,
  );
  if (pre.kind === "action") finish(handled(1, [pre.line]));
  const preAssets = pre.assets;
  if (R.badModels(preAssets)) deferNow("model preferences need Python");
  const cat =
    selecting || args.vals.has("--group") || args.vals.has("--model")
      ? loadCatalog()
      : new Map<string, YamlValue>([["models", []]]);
  const run = runMeta(args.vals.get("--run-id"), env, ap, preAssets);
  if (args.vals.has("--self") && (args.vals.get("--ref") ?? "") === "")
    args.vals.set("--ref", `orchestrator-self-${run[0]}`);
  const preOverlay = overlayGuardKey(original, harness);
  return { args, now, ap, original, preAssets, cat, selecting, run, admit, harness, preOverlay };
}

/** Run native `exhaust` with defer-before-lock, under-lock replan, and Check #62 safety. */
export function runExhaust(
  argv: readonly string[],
  env: ExhaustEnv,
  opts?: ExhaustOptions,
): CommandResult {
  return guarded(() => {
    const prepared = prepareExhaust(argv, env);
    const { args, now, ap, original, preAssets, cat, selecting, run, admit, harness, preOverlay } =
      prepared;
    const [runId, gen] = run;
    const writer = { ...env, assetsPath: ap };
    const selection = { vals: args.vals, catalog: cat, now, cwd: env.cwd, path: ap };
    if (R.isCap(preAssets, args.m))
      return runCapacity(
        preAssets,
        cat,
        args.p,
        args.vals,
        now,
        writer,
        run,
        selecting ? capacityRedirect(selection, args.p, preAssets) : undefined,
      );
    const scoped = args.vals.has("--group") || args.vals.has("--model");
    const prePlan = buildPlan(preAssets, args, now, cat);
    if (!prePlan.ok) return handled(1, prePlan.lines);
    const ledger = L.prepareLedger(writer, args.vals, now.ts, runId);
    const st: { plan: Plan; assets: YamlMap } = { plan: prePlan, assets: preAssets };
    const result = { next: undefined as ReturnType<typeof redirect> | undefined };
    const tx = (snap: { bytes: Buffer; exists: boolean }): Buffer | undefined => {
      const source = snap.exists ? snap.bytes.toString("utf8") : undefined;
      const ls = prepareExhaustLines(source, now.ts);
      if (overlayGuardKey(source, harness) !== preOverlay)
        deferNow("harnesses overlay changed under lock");
      const fresh = admit(ls);
      if (R.badModels(fresh)) deferNow("model preferences need Python");
      const fp = buildPlan(fresh, args, now, cat);
      [st.plan, st.assets] = [fp, fresh];
      if (!fp.ok) return undefined;
      const ed = editExhaustLines(
        () => P.editProviderLines(ls, args.p, fp.fields, now.ts, fp.clear, fresh),
        source,
        harness,
        args.m,
        args.p,
        fresh,
        selecting,
      );
      if (!ed.ok) {
        st.plan = { ok: false, lines: [ed.line] };
        return undefined;
      }
      const edited = ed.lines;
      const body = P.finalizeAssetsText(restoreSamples(ls), restoreSamples(edited));
      if (!selecting) return body === undefined ? undefined : Buffer.from(body, "utf8");
      const manual = providerOf(fresh, args.p)?.get("manual_reset") === true;
      result.next = redirect(
        { ...selection, ledger: ledger.real },
        { provider: args.p, scoped, manual },
        admit(edited),
        body ?? source ?? "",
      );
      return result.next.text === source ? undefined : Buffer.from(result.next.text, "utf8");
    };
    tx({ bytes: Buffer.from(original ?? "", "utf8"), exists: original !== undefined });
    const rerunArgv = ["orch.py", "exhaust", ...argv];
    try {
      editAssetsTransaction(ap, tx, {
        argv: rerunArgv,
        create: true,
        durability: preference(preAssets, "daemon.durability") === "on",
        ops: { ...nodeAssetsFileOps(), ...opts?.ops },
      });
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
    R.invalidateUnavailableDiscovery(args.m, env.env, env.cwd);
    const out = [st.plan.out];
    L.writeLedgerNote(
      ledger,
      `quota:${R.sigTok(resolvePoolId(st.assets, args.p))}:${R.sigTok(st.plan.scope)}`,
      out,
    );
    if (gen) out.push(`run-id: ${runId}`);
    if (result.next !== undefined) return handled(result.next.rc, [...out, ...result.next.lines]);
    return providerOf(st.assets, args.p)?.get("manual_reset") === true
      ? handled(3, [...out, L.manualResetAction(args.p, scoped)])
      : handled(0, [...out, ACT]);
  });
}
