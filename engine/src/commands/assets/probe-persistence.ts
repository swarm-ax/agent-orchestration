import { preference, preferenceNumber } from "../../core/assets.ts";
import { splitLines, type YamlMap, type YamlValue } from "../../core/yaml.ts";
import * as res from "../shared/result.ts";
import { AssetsContentionError, AssetsTargetError } from "./lock.ts";
import { probeEditAssets } from "./probe-document.ts";
import * as h from "./probe-live-args.ts";
import * as defaults from "./probe-live-defaults.ts";
import type { LiveProbeOptions, ProbeContext } from "./probe-live.ts";
import * as pe from "./provider-edit.ts";
import { editAssetsTransaction, resolveAssetsTarget } from "./transaction.ts";

export type ProbeTarget = ReturnType<typeof defaults.prepareTargets>[number];
export const listP = (a: YamlMap): YamlMap[] =>
  Array.isArray(a.get("providers")) ? (a.get("providers") as YamlValue[]).filter(h.isMap) : [];

const DEFAULT_WINDOW_KEYS: readonly string[] = [
  "used_percent",
  "window",
  "resets_at",
  "observed_at",
  "status",
];

function orderedWindow(
  w: Record<string, unknown>,
  prior?: readonly string[],
): Map<string, pe.YamlFieldValue> {
  const out = new Map<string, pe.YamlFieldValue>();
  const keys =
    prior === undefined
      ? DEFAULT_WINDOW_KEYS
      : prior.includes("status")
        ? prior
        : [...prior, "status"];
  for (const k of keys)
    if (Object.hasOwn(w, k) && w[k] !== undefined) out.set(k, w[k] as pe.YamlFieldValue);
  for (const [k, v] of Object.entries(w))
    if (!out.has(k) && v !== undefined) out.set(k, v as pe.YamlFieldValue);
  return out;
}

function orderedFields(
  raw: Record<string, unknown>,
  windowKeyOrders?: readonly (readonly string[])[],
): pe.ProviderFields {
  const hasWindows = Array.isArray(raw["windows"]);
  const hasGroups = Array.isArray(raw["groups"]);
  if (!hasWindows && !hasGroups) return raw as pe.ProviderFields;
  const out: Record<string, pe.YamlFieldValue> = { ...(raw as Record<string, pe.YamlFieldValue>) };
  if (hasWindows) {
    out["windows"] = (raw["windows"] as Record<string, unknown>[]).map((w, i) =>
      orderedWindow(w, windowKeyOrders?.[i]),
    );
  }
  if (hasGroups) {
    out["groups"] = (raw["groups"] as Record<string, unknown>[]).map((g) => {
      if (!Array.isArray(g["windows"])) return g as Record<string, pe.YamlFieldValue>;
      return {
        ...(g as Record<string, pe.YamlFieldValue>),
        windows: (g["windows"] as Record<string, unknown>[]).map((w) => orderedWindow(w)),
      };
    });
  }
  return out;
}

export function mergeActs(
  { next: nextIn, assets: admitted }: Pick<ProbeContext["refresh"], "next" | "assets">,
  st: ProbeContext,
  emits: h.ProbeEmit[],
): { next: string[]; tally: Record<string, number>; worst: number } {
  const threshold = st.p.lowThreshold ?? preferenceNumber(st.a, "low_threshold", 85);
  const exhaustedThreshold =
    st.p.exhaustedThreshold ?? preferenceNumber(st.a, "exhausted_threshold", 98);
  const byId = new Map<string, YamlMap>();
  for (const p of listP(admitted)) {
    const id = h.strOf(p, "id");
    if (h.has(id)) byId.set(id, p);
  }
  let [next, worst] = [nextIn, 0];
  const tally: Record<string, number> = {};
  for (const act of st.acts) {
    if (!act.ok) {
      emits.push({ text: act.text, compact: true });
      tally["unverified"] = (tally["unverified"] ?? 0) + 1;
      continue;
    }
    const cur = byId.get(act.pid);
    const rec = cur === undefined ? {} : (h.yamlToPlain(cur) as h.ProbeRecord);
    const o = {
      cfg: act.cfg,
      assetsPath: st.raw,
      providerId: act.pid,
      now: st.now,
      threshold,
      exhaustedThreshold,
      manualReset: cur?.get("manual_reset") === true,
      worst,
    };
    const m = Object.hasOwn(act.res, "groups")
      ? h.mergeGroupSample(rec, act.res, o)
      : h.mergeAccountSample(rec, act.res, o);
    next = pe.editProviderLines(
      next,
      act.pid,
      orderedFields(m.fields, act.windowKeyOrders),
      st.nowIso,
      m.clear,
      admitted,
    );
    emits.push(...m.emits);
    for (const [k, v] of Object.entries(m.tallyDelta)) tally[k] = (tally[k] ?? 0) + v;
    worst = m.worst;
  }
  return { next, tally, worst };
}

type Edit = {
  next: string[];
  notes: h.ProbeEmit[];
  tally?: Record<string, number>;
  worst?: number;
};
type Document = ReturnType<typeof h.probeDocument>;
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

function validate(
  st: ProbeContext,
  previous: Document,
  doc: Document,
  protectedIds: readonly string[],
) {
  if (doc.existed !== previous.existed) res.deferNow("existence changed");
  const unchanged = h.probeSaveRows(previous, doc, protectedIds);
  const { a } = doc;
  if (
    st.p.provider !== undefined &&
    defaults.resolvePoolId(a, st.p.provider) !== defaults.resolvePoolId(st.a, st.p.provider)
  )
    res.deferNow("probe selection changed");
  if (st.history.kind === "append") {
    defaults.checkProbeLayout(defaults.ledgerPath(st), preference(a, "ledger.layout"), "defer");
    if (defaults.rotateAt(a) !== st.history.binding.rotation) res.deferNow("quota history changed");
  }
  if (st.p.capabilities)
    defaults.checkProbeLayout(defaults.ledgerPath(st), preference(a, "ledger.layout"), "refuse");
  return unchanged;
}

// Only the pure edit repeats on a staging race. Advance the baseline after publication,
// so a subsequent writer can never be mistaken for this probe's own expiry or sample.
export function probeWriter(
  st: ProbeContext,
  rerun: readonly string[],
  recheck: (
    doc: Document,
    previous: Document,
    observed: ReadonlySet<string>,
    unchanged: (id: string) => boolean,
  ) => void,
  o?: LiveProbeOptions,
) {
  let previous: Document = st;
  const opts = {
    ...o,
    argv: rerun,
    create: st.p.init,
    durability: st.existed && preference(st.a, "daemon.durability") === "on",
    ops: st.ops,
  };
  return function publish(
    protectedIds: readonly string[],
    observed: ReadonlySet<string>,
    edit: (doc: Document) => Edit,
  ): { doc: Document; value: Edit } {
    let accepted: { doc: Document; value: Edit } | undefined;
    try {
      editAssetsTransaction(
        st.real,
        ({ bytes, exists }) => {
          if (resolveAssetsTarget(st.raw, st.ops) !== st.real)
            res.deferNow("assets target changed");
          const base = exists ? decoder.decode(bytes) : undefined;
          const doc = base === previous.snapshot ? previous : h.probeDocument(base, st.harness);
          if (base !== previous.snapshot)
            recheck(doc, previous, observed, validate(st, previous, doc, protectedIds));
          const value = edit(doc);
          const body = pe.finalizeAssetsText(splitLines(doc.preText ?? ""), value.next);
          const snapshot = body === undefined ? undefined : doc.bom + body;
          // Our own serialized samples may include group names outside caller admission.
          // A different snapshot always goes through full admission on the next locked read.
          if (body === undefined) accepted = { doc, value };
          else {
            const source = probeEditAssets(body);
            const a = h.probeEditView(source, st.harness);
            accepted = {
              doc: {
                ...doc,
                a,
                sourceRows: source.get("providers"),
                snapshot,
                preText: body,
                existed: true,
              },
              value,
            };
          }
          return snapshot === undefined ? undefined : Buffer.from(snapshot);
        },
        opts,
      );
    } catch (err) {
      if (
        res.deferralReason(err) !== undefined ||
        res.finishedResult(err) !== undefined ||
        err instanceof AssetsTargetError
      )
        res.finish(
          res.handled(1, [
            `action: assets changed during write; rerun ${rerun.map(h.shellQuote).join(" ")}`,
          ]),
        );
      if (err instanceof AssetsContentionError) res.finish(res.handled(1, [err.actionLine]));
      throw err;
    }
    if (!accepted) throw new Error("missing probe publication");
    previous = accepted.doc;
    return accepted;
  };
}

export function sampleBatch(
  st: ProbeContext,
  plans: readonly ProbeTarget[],
  publish: ReturnType<typeof probeWriter>,
  baseline: Document,
  emits: h.ProbeEmit[],
  mark: (phase: string) => void,
): {
  worst: number;
  tally: Record<string, number>;
  rows: ProbeContext["rows"];
  observed: Set<string>;
} {
  const observed = new Set<string>();

  const tally: Record<string, number> = {};
  let worst = 0;
  const rows: h.QuotaSampleRow[] = [];
  for (const plan of plans) {
    mark("sampling providers");
    const sample = plan.kind === "live" ? plan.run() : plan.sample;

    if (sample.kind === "manual") {
      observed.add(sample.pid);
      continue;
    }
    if (sample.kind === "unverified") {
      emits.push({ text: sample.pid + ": " + sample.text, compact: true });
      tally["unverified"] = (tally["unverified"] ?? 0) + 1;
      continue;
    }
    mark("saving assets");
    const one = defaults.collectProbeResults([sample]);
    rows.push(...one.rows);
    const { value } = publish([sample.pid], observed, (doc) => {
      h.probeSaveRows(baseline, doc, [sample.pid]);
      const notes: h.ProbeEmit[] = [];
      const merged = mergeActs(
        { next: splitLines(doc.preText ?? ""), assets: doc.a },
        { ...st, ...one },
        notes,
      );
      return { ...merged, notes };
    });

    observed.add(sample.pid);
    emits.push(...value.notes);
    worst = Math.max(worst, value.worst ?? 0);
    for (const [k, v] of Object.entries(value.tally ?? {})) tally[k] = (tally[k] ?? 0) + v;
  }
  mark("saving assets");

  return { worst, tally, rows, observed };
}
