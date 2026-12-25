// Native K5 `exhaust` assets writer and friction-signal ledger append (#618).
import { preference, type YamlMap, type YamlValue } from "../../core/entry.ts";
import { deferNow, guarded, handled, type CommandResult } from "../shared/result.ts";
import { admitAssetsMapping, resolvePoolId } from "./admit.ts";
import { freshRunId, prepareLedger, readPre, writeLedgerNote } from "./exhaust-ledger.ts";
import {
  SPLIT_RE,
  flagStamp,
  fmtOff,
  isCap,
  localStamp,
  nk,
  offMin,
  openThread,
  parseReset,
  resolve,
  sigTok,
  type Now,
} from "./exhaust-reset.ts";
import { AssetsContentionError, AssetsTargetError } from "./lock.ts";
import {
  editProviderLines,
  finalizeAssetsText,
  prepareAssetsLines,
  type ProviderFields,
  type YamlFieldValue as Fv,
} from "./provider-edit.ts";
import { editAssetsTransaction, nodeAssetsFileOps, type AssetsFileOps } from "./transaction.ts";

export type ExhaustEnv = {
  cwd: string;
  assetsPath: string;
  env: Readonly<Record<string, string | undefined>>;
  skillVersion: string;
  now?: () => Date;
  durable?: boolean;
};
export type ExhaustOptions = { ops?: Partial<AssetsFileOps> };
type Parsed = { p: string; m: string; vals: Map<string, string> };
type Plan =
  | { ok: false; lines: string[] }
  | { ok: true; fields: ProviderFields; clear: string[]; out: string; scope: string };

const ACT =
  "action: run select (or defer) with the exhausted model removed and follow its action: line";
const VF = new Set("--run-id --ledger --repo --assets --group --ref --now".split(" "));
const DF = new Set(
  "--idempotency-key --model --catalog --self --schedule --coordination --complexity --risk --available --role --implementer --ui --below-tier --full --help -h".split(
    " ",
  ),
);
const LOCK_K = ["status", "used_percent", "window", "windows", "exhausted_until", "resets_at"];
const str = (v: unknown) => (typeof v === "string" ? v : "");
const truthy = (v: unknown) => v !== undefined && v !== null && v !== false && v !== 0 && v !== "";
const okP = (fields: ProviderFields, clear: string[], out: string, scope: string): Plan => ({
  ok: true,
  fields,
  clear,
  out,
  scope,
});
const maps = (v: YamlValue | undefined): YamlMap[] => {
  const out: YamlMap[] = [];
  if (Array.isArray(v)) for (const x of v) if (x instanceof Map) out.push(x);
  return out;
};
const hasWin = (m: YamlMap) => truthy(m.get("window")) || maps(m.get("windows")).length > 0;
const isCarrier = (g: Map<string, Fv>) =>
  g.get("exhausted_models") instanceof Map &&
  (g.get("exhausted_models") as Map<string, Fv>).size > 0 &&
  LOCK_K.every((k) => !g.has(k));
const isAg = (p: YamlMap) =>
  p.get("policy") !== "avoid" &&
  (p.get("probe") instanceof Map && truthy((p.get("probe") as YamlMap).get("kind"))
    ? nk(str((p.get("probe") as YamlMap).get("kind"))) === "antigravity"
    : !truthy(p.get("pay_per_use")) && nk(str(p.get("id"))) === "antigravity");
const parts = (p: YamlMap | undefined) =>
  p !== undefined && (isAg(p) || maps(p.get("groups")).some(hasWin));
const toFv = (v: YamlValue): Fv => {
  if (!(v instanceof Map)) return Array.isArray(v) ? v.map(toFv) : v;
  const o = new Map<string, Fv>();
  v.forEach((x, k) => o.set(k, toFv(x)));
  return o;
};

function parseArgs(argv: readonly string[]): Parsed {
  const [vals, pos] = [new Map<string, string>(), [] as string[]];
  for (let i = 0; i < argv.length; i += 1) {
    const t = argv[i] ?? "";
    const k = t.includes("=") ? t.slice(0, t.indexOf("=")) : t;
    if (t.includes("\ufffd") || DF.has(k)) deferNow(`arg ${k}`);
    if (VF.has(k)) {
      const v = t.includes("=") ? t.slice(t.indexOf("=") + 1) : argv[++i];
      if (v === undefined || v.includes("\ufffd") || vals.has(k) || (v === "" && k === "--group"))
        deferNow(`flag ${k}`);
      vals.set(k, v);
    } else if (t.startsWith("-")) deferNow(`flag ${t}`);
    else pos.push(t);
  }
  const p = pos[0] ?? "";
  if (pos.length !== 2 || p === "" || p !== p.trim()) deferNow("exhaust args");
  return { p, m: pos[1] ?? "", vals };
}

function findGroup(gs: YamlMap[], ga: string): number {
  const [gn, low] = [nk(ga), ga.trim().toLowerCase()];
  const i = gs.findIndex((g) => !truthy(g.get("unprobed")) && nk(str(g.get("name"))) === gn);
  if (i >= 0) return i;
  const j = gs.findIndex(
    (g) => !truthy(g.get("unprobed")) && str(g.get("name")).toLowerCase().includes(low),
  );
  return j >= 0 ? j : deferNow("group lookup needs Python");
}

function bestGroup(gs: Map<string, Fv>[]): Map<string, Fv> | undefined {
  const obs = gs.filter((g) => !truthy(g.get("unprobed")));
  const pools = obs.filter((g) => !isCarrier(g));
  const rk = (g: Map<string, Fv>): number[] => {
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

function planGroup(
  p: YamlMap | undefined,
  prov: string,
  ga: string,
  until: string,
  note: string,
  ok: boolean,
  unp: string,
): Plan {
  const ex = maps(p?.get("groups"));
  if (ex.length === 0) deferNow("ungrouped --group seed needs Python");
  const [cm, cf]: [Map<string, Fv>[], Fv[]] = [[], []];
  for (const m of ex) {
    const c = toFv(m) as Map<string, Fv>;
    cm.push(c);
    cf.push(c);
  }
  const tgt = cm[findGroup(ex, ga)];
  if (!tgt) return deferNow("group lookup needs Python");
  tgt.set("status", "exhausted");
  tgt.set("exhausted_until", until);
  tgt.set("status_note", note);
  if (ok) tgt.delete("unparsed");
  else tgt.set("unparsed", true);
  const gn = str(tgt.get("name"));
  const out = `${prov} (${gn}): exhausted until ${until}${unp}`;
  if (!parts(p)) return okP({ groups: cf }, [], out, gn);
  const best = bestGroup(cm);
  const st = str(best?.get("status")) || "ok";
  const f: Record<string, Fv> = { status: st, groups: cf };
  const isEx = st === "exhausted";
  if (isEx) {
    const r = str(best?.get("exhausted_until")) || str(best?.get("resets_at")) || until;
    [f.exhausted_until, f.resets_at] = [r, r];
  }
  const clr = isEx ? ["status_note", "unparsed"] : ["exhausted_until", "status_note", "unparsed"];
  return okP(f, clr, out, gn);
}

function buildPlan(assets: YamlMap, args: Parsed, now: Now): Plan {
  if (isCap(assets, args.m)) deferNow("capacity failure needs Python");
  const key = nk(resolvePoolId(assets, args.p));
  const p = maps(assets.get("providers")).find((e) => nk(str(e.get("id"))) === key);
  if (p?.get("manual_reset") === true) deferNow("manual_reset provider");
  const [ga, cg] = [args.vals.get("--group"), maps(p?.get("groups"))];
  if (ga === undefined && cg.length > 0 && parts(p))
    return {
      ok: false,
      lines: [
        `error: ${args.p}: quota is split into groups (${cg.map((g) => str(g.get("name"))).join(", ")}); pass --model <id> for the model that hit the limit (or --group <name>) so the other groups stay usable`,
        "action: rerun exhaust with --model <id> (or --group <name>)",
      ],
    };
  if (p !== undefined && (hasWin(p) || cg.some(hasWin))) deferNow("sampled windows");
  const reset = parseReset(args.m, now, preference(assets, "quota_reset_timezone"));
  const until = reset ?? fmtOff(now.ms + 3_600_000, now.off);
  const ls = args.m.split(SPLIT_RE);
  if (args.m !== "" && ls.at(-1) === "") ls.pop();
  const [note, unp] = [
    Array.from(ls.join(" ").replaceAll('"', "'")).slice(0, 200).join(""),
    reset === undefined ? " (unparsed, +1h default)" : "",
  ];
  if (ga !== undefined) return planGroup(p, args.p, ga, until, note, reset !== undefined, unp);
  const f: Record<string, Fv> = {
    status: "exhausted",
    exhausted_until: until,
    status_note: `"${note}"`,
  };
  if (reset === undefined) f.unparsed = "true";
  return okP(
    f,
    reset === undefined ? [] : ["unparsed"],
    `${args.p}: exhausted until ${until}${unp}`,
    "provider",
  );
}

const runMeta = (given: string | undefined, env: ExhaustEnv, ap: string): [string, boolean] => {
  if (given !== undefined) return [given, false];
  const h = openThread({ ...env, assetsPath: ap }).harness;
  const tid =
    (h === "t3"
      ? env.env.T3CODE_THREAD_ID
      : h === "codex"
        ? env.env.CODEX_THREAD_ID
        : ""
    )?.trim() ?? "";
  return tid !== "" ? [tid, false] : [freshRunId(), true];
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
    const ts = rawNow === undefined ? localStamp(env.now?.() ?? new Date()) : flagStamp(rawNow);
    const [now, ap] = [
      { ts, ms: Date.parse(ts), off: offMin(ts.slice(19)) },
      resolve(env.cwd, args.vals.get("--assets") ?? env.assetsPath),
    ];
    const preLines = prepareAssetsLines(readPre(ap), now.ts);
    const preAssets = admitAssetsMapping(preLines.join("\n"));
    const prePlan = buildPlan(preAssets, args, now);
    if (!prePlan.ok) return handled(1, prePlan.lines);
    editProviderLines(preLines, args.p, prePlan.fields, now.ts, prePlan.clear);
    const [runId, gen] = runMeta(args.vals.get("--run-id"), env, ap);
    const ledger = prepareLedger(
      { ...env, assetsPath: ap, durable: env.durable !== false },
      ap,
      args.vals,
      now.ts,
      runId,
    );
    const st: { plan: Plan; pool: string } = {
      plan: prePlan,
      pool: resolvePoolId(preAssets, args.p),
    };
    const tx = (snap: { bytes: Buffer; exists: boolean }): Buffer | undefined => {
      const ls = prepareAssetsLines(snap.exists ? snap.bytes.toString("utf8") : undefined, now.ts);
      const fresh = admitAssetsMapping(ls.join("\n"));
      const fp = buildPlan(fresh, args, now);
      [st.plan, st.pool] = [fp, resolvePoolId(fresh, args.p)];
      if (!fp.ok) return undefined;
      const body = finalizeAssetsText(
        ls,
        editProviderLines(ls, args.p, fp.fields, now.ts, fp.clear),
      );
      return body === undefined ? undefined : Buffer.from(body, "utf8");
    };
    const txOpts = {
      argv: ["orch.py", ...argv],
      create: true,
      durability: preference(preAssets, "daemon.durability") === "on",
      ops: { ...nodeAssetsFileOps(), ...opts?.ops },
    };
    try {
      editAssetsTransaction(ap, tx, txOpts);
    } catch (e) {
      if (e instanceof AssetsContentionError) return handled(1, [e.actionLine]);
      if (e instanceof AssetsTargetError) deferNow(e.message);
      throw e;
    }
    if (!st.plan.ok) return handled(1, st.plan.lines);
    const out = [st.plan.out];
    writeLedgerNote(ledger, `quota:${sigTok(st.pool)}:${sigTok(st.plan.scope)}`, out);
    if (gen) out.push(`run-id: ${runId}`);
    return handled(0, [...out, ACT]);
  });
}
