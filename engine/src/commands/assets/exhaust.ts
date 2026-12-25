// Native K5 `exhaust` assets writer and friction-signal ledger append (#618).
import { preference, type YamlMap, type YamlValue } from "../../core/entry.ts";
import { openCatalog } from "../../host/catalog.ts";
import { deferNow, guarded, handled, type CommandResult } from "../shared/result.ts";
import { admitAssetsMapping, resolvePoolId } from "./admit.ts";
import { freshRunId, prepareLedger, readAssetsPre, writeLedgerNote } from "./exhaust-ledger.ts";
import {
  INDIV_RE,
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

const ACTION =
  "action: run select (or defer) with the exhausted model removed and follow its action: line";
const VF = new Set(
  "--run-id --ledger --repo --assets --group --model --ref --now --catalog".split(" "),
);
const DF = new Set(
  "--idempotency-key --self --schedule --coordination --complexity --risk --available --role --implementer --ui --below-tier --full --help -h".split(
    " ",
  ),
);
const str = (v: unknown) => (typeof v === "string" ? v : "");
const maps = (v: unknown): YamlMap[] => (Array.isArray(v) ? v.filter((x) => x instanceof Map) : []);
const okPlan = (fields: ProviderFields, clear: string[], out: string, scope: string): Plan => ({
  ok: true,
  fields,
  clear,
  out,
  scope,
});
const errPlan = (msg: string, action: string): Plan => ({ ok: false, lines: [msg, action] });
const notUnprobed = (g: Map<string, unknown>) => {
  const u = g.get("unprobed");
  return u === undefined || u === null || u === false || u === 0 || u === "";
};

function parseArgs(argv: readonly string[]): Parsed {
  const [vals, pos] = [new Map<string, string>(), [] as string[]];
  for (let i = 0; i < argv.length; i += 1) {
    const t = argv[i] ?? "";
    if (t.includes("\ufffd")) deferNow("non-UTF-8 argument needs Python");
    const eq = t.indexOf("=");
    const k = eq >= 0 ? t.slice(0, eq) : t;
    if (DF.has(k) || k === "--catalog") deferNow(`flag ${k} needs Python`);
    if (VF.has(k)) {
      const v = eq >= 0 ? t.slice(eq + 1) : argv[++i];
      if (v === undefined || v.includes("\ufffd") || vals.has(k))
        deferNow(`flag ${k} needs Python`);
      vals.set(k, v);
    } else if (t.startsWith("-")) deferNow(`unsupported flag ${t}`);
    else pos.push(t);
  }
  if (pos.length !== 2) deferNow("exhaust positional args need Python");
  return { p: pos[0] ?? "", m: pos[1] ?? "", vals };
}

function toFv(v: YamlValue): Fv {
  if (!(v instanceof Map)) return Array.isArray(v) ? v.map(toFv) : v;
  const out = new Map<string, Fv>();
  v.forEach((x, k) => out.set(k, toFv(x)));
  return out;
}
const parts = (p: YamlMap | undefined) =>
  p !== undefined &&
  (p.get("probe") === "antigravity" ||
    p.get("id") === "antigravity" ||
    maps(p.get("groups")).some(
      (g) => Boolean(g.get("window")) || maps(g.get("windows")).length > 0,
    ));

function cidOf(raw: string, prov: string, env: ExhaustEnv, ap: string): string {
  const c = raw.indexOf(":");
  const cid = c >= 0 && nk(raw.slice(0, c)) === nk(prov) ? raw.slice(c + 1) : raw;
  const t = nk(cid);
  for (const m of maps(openCatalog({ cwd: env.cwd, assetsPath: ap, env: env.env }).get("models"))) {
    const [id, al] = [str(m.get("id")), m.get("aliases")];
    if (
      id !== "" &&
      (nk(id) === t || (Array.isArray(al) && al.some((a) => typeof a === "string" && nk(a) === t)))
    )
      return id;
  }
  return cid;
}

function findG(gs: YamlMap[], ga?: string, cid?: string): number {
  const obs = gs.map((g, i) => ({ g, i })).filter(({ g }) => notUnprobed(g));
  if (ga !== undefined) {
    const [gn, low] = [nk(ga), ga.trim().toLowerCase()];
    return (
      obs.find(({ g }) => nk(str(g.get("name"))) === gn)?.i ??
      obs.find(({ g }) => str(g.get("name")).toLowerCase().includes(low))?.i ??
      -1
    );
  }
  if (cid === undefined) return -1;
  const t = nk(cid);
  return (
    obs.find(({ g }) => {
      const ms = g.get("models");
      return Array.isArray(ms) && ms.length > 0
        ? ms.some((m) => typeof m === "string" && nk(m) === t)
        : nk(str(g.get("name"))) === t;
    })?.i ?? -1
  );
}

function bestG(gs: Map<string, Fv>[]) {
  const k = (g: Map<string, Fv>): [number, number, number] => {
    const st = str(g.get("status") ?? "ok");
    const sr = st === "exhausted" ? 2 : st === "low" ? 1 : 0;
    const r = str(g.get("exhausted_until") ?? g.get("resets_at"));
    const ts = r !== "" && !Number.isNaN(Date.parse(r)) ? Date.parse(r) : Infinity;
    const pct = typeof g.get("used_percent") === "number" ? (g.get("used_percent") as number) : 0;
    return sr === 2 ? [sr, ts, pct] : [sr, pct, ts];
  };
  return gs.filter(notUnprobed).sort((a, b) => {
    const [x, y] = [k(a), k(b)];
    return x[0] - y[0] || x[1] - y[1] || x[2] - y[2];
  })[0];
}

function setExhausted(g: Map<string, Fv>, until: string, note: string, ok: boolean): void {
  g.set("status", "exhausted");
  g.set("exhausted_until", until);
  g.set("status_note", note);
  if (ok) g.delete("unparsed");
  else g.set("unparsed", true);
}

function seedGroup(
  p: YamlMap | undefined,
  prov: string,
  ga: string | undefined,
  cid: string | undefined,
  indiv: boolean,
  until: string,
  note: string,
  ok: boolean,
  unp: string,
): Plan {
  const gn = ga ?? cid ?? "default";
  const s = new Map<string, Fv>([
    ["name", gn],
    ["models", cid !== undefined ? [cid] : []],
  ]);
  if (indiv && cid !== undefined) s.set("exhausted_models", new Map([[cid, until]]));
  else setExhausted(s, until, note, ok);
  const tag = indiv ? "individually " : "";
  return okPlan(
    { status: str(p?.get("status")) || "ok", groups: [s] },
    [],
    `${prov} (${gn}): ${tag}exhausted until ${until}${unp}`,
    ga ?? cid ?? gn,
  );
}

function updateIndiv(
  prov: string,
  cloned: Map<string, Fv>[],
  tgt: Map<string, Fv>,
  cid: string,
  until: string,
  unp: string,
): Plan {
  const [nx, pv] = [new Map<string, Fv>(), tgt.get("exhausted_models")];
  if (pv instanceof Map)
    pv.forEach((v: Fv, k: string) => {
      if (nk(k) !== nk(cid)) nx.set(k, v);
    });
  nx.set(cid, until);
  tgt.set("exhausted_models", nx);
  const gn = str(tgt.get("name"));
  return okPlan(
    { groups: cloned },
    [],
    `${prov} (${cid} in ${gn}): individually exhausted until ${until}${unp}`,
    cid,
  );
}

function summarizeGroupFields(
  p: YamlMap | undefined,
  cloned: Map<string, Fv>[],
  until: string,
): { fields: Record<string, Fv>; clear: string[] } {
  if (!parts(p)) return { fields: { groups: cloned }, clear: [] };
  const best = bestG(cloned);
  const st = str(best?.get("status")) || str(p?.get("status")) || "ok";
  const fields: Record<string, Fv> = { status: st, groups: cloned };
  if (st !== "exhausted") return { fields, clear: ["exhausted_until", "status_note", "unparsed"] };
  const r = str(best?.get("exhausted_until")) || str(best?.get("resets_at")) || until;
  fields.exhausted_until = r;
  fields.resets_at = r;
  return { fields, clear: ["status_note", "unparsed"] };
}

function planGroup(
  p: YamlMap | undefined,
  args: Parsed,
  until: string,
  note: string,
  ok: boolean,
  unp: string,
  env: ExhaustEnv,
  ap: string,
): Plan {
  const [ga, ma] = [args.vals.get("--group"), args.vals.get("--model")];
  const indiv = ma !== undefined && ga === undefined && INDIV_RE.test(args.m);
  const cid = ma !== undefined ? cidOf(ma, args.p, env, ap) : undefined;
  const ex = maps(p?.get("groups"));
  if (ex.length === 0) return seedGroup(p, args.p, ga, cid, indiv, until, note, ok, unp);
  const cloned = ex.map((m) => toFv(m) as Map<string, Fv>);
  let idx = findG(ex, ga, cid);
  if (idx < 0 && ma !== undefined && ga === undefined && (indiv || !parts(p))) {
    cloned.push(
      new Map<string, Fv>([
        ["name", cid ?? ""],
        ["models", [cid ?? ""]],
      ]),
    );
    idx = cloned.length - 1;
  }
  const tgt = cloned[idx];
  if (!tgt)
    return errPlan(
      `error: ${args.p}: no matching quota group for ${ga ?? ma ?? ""}`,
      "action: rerun exhaust with a --group name or --model id listed in the provider's groups in assets.yaml",
    );
  if (indiv && cid !== undefined) return updateIndiv(args.p, cloned, tgt, cid, until, unp);
  setExhausted(tgt, until, note, ok);
  const gn = str(tgt.get("name"));
  const { fields, clear } = summarizeGroupFields(p, cloned, until);
  const scope = ga !== undefined ? gn : (cid ?? gn);
  return okPlan(fields, clear, `${args.p} (${gn}): exhausted until ${until}${unp}`, scope);
}

function buildPlan(assets: YamlMap, args: Parsed, now: Now, env: ExhaustEnv, ap: string): Plan {
  if (isCap(assets, args.m)) deferNow("capacity failure needs Python");
  const key = nk(resolvePoolId(assets, args.p));
  const p = maps(assets.get("providers")).find((e) => nk(str(e.get("id"))) === key);
  if (p?.get("manual_reset") === true) deferNow("manual_reset provider needs Python");
  if (maps(p?.get("windows")).length > 0) deferNow("sampled windows need Python");
  const reset = parseReset(args.m, now, preference(assets, "quota_reset_timezone"));
  const until = reset ?? fmtOff(now.ms + 3_600_000, now.off);
  const ls = args.m.split(SPLIT_RE);
  if (args.m !== "" && ls.at(-1) === "") ls.pop();
  const [note, unp] = [
    ls.join(" ").replaceAll('"', "'").slice(0, 200),
    reset === undefined ? " (unparsed, +1h default)" : "",
  ];
  if (args.vals.has("--group") || args.vals.has("--model"))
    return planGroup(p, args, until, note, reset !== undefined, unp, env, ap);
  const cg = maps(p?.get("groups"));
  if (cg.length > 0 && parts(p))
    return errPlan(
      `error: ${args.p}: quota is split into groups (${cg.map((g) => str(g.get("name"))).join(", ")}); pass --model <id> for the model that hit the limit (or --group <name>) so the other groups stay usable`,
      "action: rerun exhaust with --model <id> (or --group <name>)",
    );
  const fields: Record<string, Fv> = {
    status: "exhausted",
    exhausted_until: until,
    status_note: `"${note}"`,
  };
  if (reset === undefined) fields.unparsed = "true";
  return okPlan(
    fields,
    reset === undefined ? [] : ["unparsed"],
    `${args.p}: exhausted until ${until}${unp}`,
    "provider",
  );
}

function runMeta(args: Parsed, env: ExhaustEnv, ap: string): { id: string; gen: boolean } {
  const given = args.vals.get("--run-id");
  if (given !== undefined) return { id: given, gen: false };
  const h = openThread({ cwd: env.cwd, assetsPath: ap, env: env.env }).harness;
  const tid =
    (h === "t3"
      ? env.env.T3CODE_THREAD_ID
      : h === "codex"
        ? env.env.CODEX_THREAD_ID
        : undefined
    )?.trim() ?? "";
  return tid !== "" ? { id: tid, gen: false } : { id: freshRunId(), gen: true };
}

/** Run native `exhaust` with strict defer-before-lock and Check #62 write safety. */
export function runExhaust(
  argv: readonly string[],
  env: ExhaustEnv,
  opts?: ExhaustOptions,
): CommandResult {
  return guarded(() => {
    const args = parseArgs(argv);
    const rawNow = args.vals.get("--now");
    if (rawNow === undefined && env.env.TZ !== process.env.TZ)
      deferNow("TZ differs from process TZ");
    const ts = rawNow === undefined ? localStamp(env.now?.() ?? new Date()) : flagStamp(rawNow);
    const [now, ap] = [
      { ts, ms: Date.parse(ts), off: offMin(ts.slice(19)) },
      resolve(env.cwd, args.vals.get("--assets") ?? env.assetsPath),
    ];
    const preText = readAssetsPre(ap);
    const preLines = prepareAssetsLines(preText, now.ts);
    const preAssets = admitAssetsMapping(preLines.join("\n"));
    const plan = buildPlan(preAssets, args, now, env, ap);
    if (!plan.ok) return handled(1, plan.lines);
    editProviderLines(preLines, args.p, plan.fields, now.ts, plan.clear);
    const run = runMeta(args, env, ap);
    const ledger = prepareLedger(env.cwd, ap, env.env, env.skillVersion, env.durable !== false, {
      repo: args.vals.get("--repo") ?? "",
      ledger: args.vals.get("--ledger") ?? "",
      ts: now.ts,
      sig: `quota:${sigTok(resolvePoolId(preAssets, args.p))}:${sigTok(plan.scope)}`,
      ref: args.vals.get("--ref"),
      runId: run.id,
    });
    try {
      editAssetsTransaction(
        ap,
        (snap) => {
          const ls = prepareAssetsLines(
            snap.exists ? snap.bytes.toString("utf8") : undefined,
            now.ts,
          );
          const out = finalizeAssetsText(
            ls,
            editProviderLines(ls, args.p, plan.fields, now.ts, plan.clear),
          );
          return out === undefined ? undefined : Buffer.from(out, "utf8");
        },
        {
          argv: ["orch.py", ...argv],
          create: true,
          durability: preference(preAssets, "daemon.durability") === "on",
          ops: { ...nodeAssetsFileOps(), ...opts?.ops },
        },
      );
    } catch (e) {
      if (e instanceof AssetsContentionError) return handled(1, [e.actionLine]);
      if (e instanceof AssetsTargetError) deferNow(e.message);
      throw e;
    }
    const out = [plan.out];
    writeLedgerNote(ledger, out);
    if (run.gen) out.push(`run-id: ${run.id}`);
    out.push(ACTION);
    return handled(0, out);
  });
}
