// Harness overlays and selector/rekey helpers for `followups` (#618 A5).
import { createHash } from "node:crypto";

import { preference } from "../../core/assets.ts";
import { splitLines, stripComment, type YamlMap, type YamlValue } from "../../core/yaml.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { casefold } from "../../plan-catalog/states.ts";
import { shown } from "../../supervision/text.ts";
import { validPolicyRef } from "../landing/review-exceptions.ts";
import { deferNow, handled, type CommandResult } from "../shared/result.ts";
import { cloneMap, fkey } from "./followups-archive.ts";
import { cap, displayText } from "./followups-render.ts";

type Env = Readonly<Record<string, string | undefined>>;
type OutcomeState = {
  scheduled: boolean;
  existed: boolean;
  affected: readonly YamlMap[];
  restored: boolean;
  rekeyed: readonly [string, YamlMap][];
};
const HARNESS_ID_RE = pythonRegex(String.raw`^[A-Za-z0-9][A-Za-z0-9._-]*\Z`);
const PROVIDER_ID_RE = pythonRegex(String.raw`^[A-Za-z0-9._/-]+\Z`);
const EXPIRE_FLOAT_RE = pythonRegex(
  String.raw`(?:^|[\s{,])["']?expire_after_days["']?\s*:\s*-?\d+(?:\.\d*|[eE][+-]\d+)`,
);
const ESC: Readonly<Record<string, string>> = {
  '"': '\\"',
  "\\": "\\\\",
  "\b": "\\b",
  "\f": "\\f",
  "\n": "\\n",
  "\r": "\\r",
  "\t": "\\t",
};

export function detectHarness(env: Env): string | undefined {
  const explicit = env.AGENT_ORCHESTRATION_HARNESS?.trim();
  if (explicit !== undefined && explicit !== "") return explicit;
  const t3 = env.T3CODE_THREAD_ID?.trim();
  if (t3 !== undefined && t3 !== "") return "t3";
  const codex = env.CODEX_THREAD_ID?.trim();
  return codex !== undefined && codex !== "" ? "codex" : undefined;
}
function mergeMaps(base: YamlMap, overlay: YamlMap): YamlMap {
  const out: YamlMap = new Map(base);
  for (const [k, v] of Array.from(overlay)) {
    const cur = out.get(k);
    out.set(k, v instanceof Map ? mergeMaps(cur instanceof Map ? cur : new Map(), v) : v);
  }
  return out;
}
export function effectivePreference(
  assets: YamlMap,
  key: string,
  harness: string | undefined,
): YamlValue | undefined {
  const hs = assets.get("harnesses");
  const scope = harness !== undefined && hs instanceof Map ? hs.get(harness) : undefined;
  const own = scope instanceof Map ? scope.get("preferences") : undefined;
  if (!(own instanceof Map)) return preference(assets, key);
  const base = assets.get("preferences");
  return preference(
    new Map([["preferences", mergeMaps(base instanceof Map ? base : new Map(), own)]]),
    key,
  );
}
function addAlias(
  targets: Map<string | undefined, Map<string, Set<string>>>,
  scope: string | undefined,
  names: YamlValue,
  poolId: string,
): void {
  if (!Array.isArray(names)) deferNow("invalid provider aliases");
  for (const name of names) {
    if (typeof name !== "string" || !PROVIDER_ID_RE.test(name))
      deferNow("invalid provider aliases");
    const byAlias = targets.get(scope) ?? new Map<string, Set<string>>();
    const key = casefold(name);
    byAlias.set(key, (byAlias.get(key) ?? new Set<string>()).add(poolId));
    targets.set(scope, byAlias);
  }
}
type AliasIndex = {
  targets: Map<string | undefined, Map<string, Set<string>>>;
  byFold: Map<string, string>;
};
export function hasFloatExpireDays(text: string): boolean {
  return splitLines(text).some((line) => EXPIRE_FLOAT_RE.test(stripComment(line)));
}
function buildAliasIndex(providers: readonly YamlValue[]): AliasIndex {
  const targets = new Map<string | undefined, Map<string, Set<string>>>();
  const byFold = new Map<string, string>();
  for (const entry of providers) {
    const id = entry instanceof Map ? entry.get("id") : undefined;
    if (!(entry instanceof Map) || typeof id !== "string" || id === "") continue;
    if (!PROVIDER_ID_RE.test(id)) deferNow("invalid provider id");
    const folded = casefold(id);
    if (byFold.has(folded)) deferNow("duplicate provider id");
    byFold.set(folded, id);
    const aliases = entry.get("aliases");
    if (aliases === undefined) continue;
    if (!(aliases instanceof Map)) addAlias(targets, undefined, aliases, id);
    else
      for (const [scope, raw] of Array.from(aliases)) {
        if (!HARNESS_ID_RE.test(scope)) deferNow("invalid provider alias scope");
        addAlias(targets, scope, typeof raw === "string" ? [raw] : raw, id);
      }
  }
  return { targets, byFold };
}
function validateAliasIndex(idx: AliasIndex, harness: string | undefined): void {
  for (const [scope, byAlias] of Array.from(idx.targets)) {
    const active = scope === undefined || scope === harness;
    for (const [aliasKey, owners] of Array.from(byAlias)) {
      if (owners.size > 1) deferNow("ambiguous provider alias");
      if (
        active &&
        lookupAliasOwners(idx, aliasKey, harness).size +
          Number(idx.byFold.has(aliasKey) && !owners.has(idx.byFold.get(aliasKey) as string)) >
          1
      )
        deferNow("ambiguous provider alias");
    }
  }
}
function lookupAliasOwners(idx: AliasIndex, key: string, harness: string | undefined): Set<string> {
  const out = new Set<string>();
  const first = idx.targets.get(undefined)?.get(key);
  if (first !== undefined) for (const owner of first) out.add(owner);
  if (harness !== undefined) {
    const second = idx.targets.get(harness)?.get(key);
    if (second !== undefined) for (const owner of second) out.add(owner);
  }
  return out;
}
export function resolvePoolIdForHarness(assets: YamlMap, pid: string, harness?: string): string {
  const providers = assets.get("providers");
  if (!Array.isArray(providers)) return pid;
  const idx = buildAliasIndex(providers);
  validateAliasIndex(idx, harness);
  return resolveIndexed(idx, pid, harness);
}
function resolveIndexed(idx: AliasIndex, pid: string, harness?: string): string {
  const key = casefold(pid);
  const found = lookupAliasOwners(idx, key, harness);
  const own = idx.byFold.get(key);
  if (found.size > 0 && own !== undefined) found.add(own);
  if (found.size > 1) deferNow("ambiguous provider alias");
  if (found.size === 1) return [...found][0] as string;
  if (harness === undefined && own === undefined) {
    const scoped = new Set<string>();
    for (const byAlias of idx.targets.values())
      for (const owner of byAlias.get(key) ?? []) scoped.add(owner);
    if (scoped.size > 1) deferNow("unscoped provider alias");
    if (scoped.size === 1) return [...scoped][0] as string;
  }
  return own ?? pid;
}
/** Project only the aliases visible to this caller. The source document keeps every scope. */
export function scopedProviders(assets: YamlMap, harness?: string): YamlMap {
  const rows = assets.get("providers");
  if (!Array.isArray(rows) || !rows.some((p) => p instanceof Map && p.has("aliases")))
    return assets;
  const idx = buildAliasIndex(rows);
  validateAliasIndex(idx, harness);
  const names = new Map<string, YamlValue[]>();
  for (const [scope, aliases] of Array.from(idx.targets)) {
    if (scope !== undefined && harness !== undefined && scope !== harness) continue;
    for (const key of aliases.keys()) {
      if (idx.byFold.has(key)) continue;
      const id = resolveIndexed(idx, key, harness);
      const list = names.get(id) ?? [];
      if (!list.includes(key)) list.push(key);
      names.set(id, list);
    }
  }
  const projected = rows.map((row): YamlValue => {
    if (!(row instanceof Map) || !row.has("aliases")) return row;
    const id = row.get("id");
    if (typeof id !== "string" || !id) deferNow("invalid provider id");
    return new Map(row).set("aliases", names.get(id) ?? []);
  });
  return new Map(assets).set("providers", projected);
}
function isValidPolicyRef(ref: string): boolean {
  try {
    return validPolicyRef(ref);
  } catch (err) {
    deferNow(err instanceof Error ? err.message : "policy ref needs Python");
  }
}
function dumpAscii(v: YamlValue | undefined): string {
  if (v === undefined || v === null) return "null";
  if (typeof v === "boolean") return v ? "true" : "false";
  if (typeof v === "number")
    return Number.isSafeInteger(v) && !Object.is(v, -0)
      ? String(v)
      : deferNow("non-integer JSON key");
  if (typeof v === "string") {
    let out = '"';
    for (const ch of v) {
      const code = ch.codePointAt(0) ?? 0;
      const esc = ESC[ch];
      if (esc !== undefined) out += esc;
      else if (code >= 0x20 && code < 0x7f) out += ch;
      else
        for (let i = 0; i < ch.length; i++)
          out += `\\u${ch.charCodeAt(i).toString(16).padStart(4, "0")}`;
    }
    return `${out}"`;
  }
  if (Array.isArray(v)) return `[${v.map(dumpAscii).join(",")}]`;
  const keys = [...v.keys()].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  if (keys.some((k) => Array.from(k).length !== k.length)) deferNow("astral JSON key");
  return `{${keys.map((k) => `${dumpAscii(k)}:${dumpAscii(v.get(k))}`).join(",")}}`;
}
function followupSelectors(entries: readonly YamlMap[]): [string, YamlMap][] {
  const hashes = entries.map((e) =>
    createHash("sha256").update(dumpAscii(e)).digest("hex").slice(0, 16),
  );
  const totals = new Map<string, number>();
  for (const h of hashes) totals.set(h, (totals.get(h) ?? 0) + 1);
  const seen = new Map<string, number>();
  return hashes.map((h, i) => {
    const n = (seen.get(h) ?? 0) + 1;
    seen.set(h, n);
    const total = totals.get(h) ?? 1;
    return [total === 1 ? h : `${h}-${n}-of-${total}`, entries[i] as YamlMap];
  });
}
function pyOriginStr(v: YamlValue | undefined): string {
  if (v === undefined || v === null || v === false || v === "" || v === 0) return "unknown";
  if ((Array.isArray(v) && v.length === 0) || (v instanceof Map && v.size === 0)) return "unknown";
  if (typeof v === "string") return v;
  if (v === true) return "True";
  return typeof v === "number" && Number.isSafeInteger(v)
    ? String(v)
    : deferNow("non-scalar followup origin field");
}
export const followupOrigin = (e: YamlMap): string =>
  `thread ${shown(pyOriginStr(e.get("thread")), 100)}, recorded at ${shown(pyOriginStr(e.get("recorded_at")), 50)}`;

function editCmd(
  vals: ReadonlyMap<string, string>,
  opt: "--done" | "--rekey",
  ref: string,
  quote: (s: string) => string,
  sel?: string,
  target?: string,
): string {
  const args = ref.startsWith("-") ? [`${opt}=${ref}`] : [opt, ref];
  if (target !== undefined) args.push("--ref", target);
  for (const k of ["--assets", "--ledger"] as const) {
    const v = vals.get(k);
    if (v !== undefined) args.push(k, v);
  }
  const cmd = ["orch.py", "followups", ...args].map(quote).join(" ");
  return sel !== undefined && sel !== "" ? `${cmd} --entry ${sel}` : cmd;
}
export function formatOutcome(
  op: "add" | "done" | "rekey" | "expire" | "stale" | "restore" | "list",
  vals: ReadonlyMap<string, string>,
  st: OutcomeState,
  flags: ReadonlySet<string>,
  quote: (s: string) => string,
): { exitCode: number; lines: string[] } {
  if (op === "add") {
    const [kind, ref, after] = [
      vals.get("--kind") ?? "ui-review",
      vals.get("--ref") ?? "",
      vals.get("--after") ?? "",
    ];
    const needs = vals.get("--needs") ?? (kind === "resume" ? "any" : "ui-ux-review");
    const at = after !== "" ? `, after ${after}` : "";
    const msg =
      kind !== "resume"
        ? `followup recorded: [${kind}] ${ref} (needs ${needs})${at}`
        : st.scheduled
          ? `followup already scheduled: [resume] ${ref} (needs ${needs}${at})`
          : st.existed
            ? `followup updated: [resume] ${ref} (needs ${needs}${at}); reschedule its wakeup`
            : `followup recorded: [resume] ${ref} (needs ${needs}${at})`;
    return { exitCode: 0, lines: [msg] };
  }
  const n = st.affected.length;
  if (op === "rekey") {
    const [rekey, target] = [vals.get("--rekey") ?? "", vals.get("--ref") ?? ""];
    const extra = st.rekeyed.map(
      ([t, e]) =>
        `followup: ${followupOrigin(e)}; entry ${t}; if complete, clear it with ${editCmd(vals, "--done", target, quote, t)}`,
    );
    const act =
      n > 0
        ? `re-keyed ${n} follow-up(s) from ${rekey} to ${target}`
        : "no follow-up matches --rekey";
    return { exitCode: n > 0 ? 0 : 1, lines: [...extra, `action: ${act}`] };
  }
  if (op === "done")
    return {
      exitCode: 0,
      lines: [`action: cleared ${n} followup(s) for ${vals.get("--done") ?? ""}`],
    };
  return { exitCode: 0, lines: archiveOutcome(op, st, flags.has("--full")) };
}
function archiveOutcome(op: string, st: OutcomeState, full: boolean): string[] {
  const n = st.affected.length;
  const label = op === "stale" ? "stale" : op === "restore" ? "restored" : "archived";
  const lines = st.affected.map(
    (e) =>
      `${label}: [${displayText(e.get("kind"), 30, full)}] ${displayText(e.get("ref"), 120, full)}`,
  );
  let act = n
    ? `archived ${n} follow-up(s); use orch.py followups --restore <ref> to recover an entry`
    : "no stale follow-ups to archive";
  if (op === "stale")
    act = n
      ? "review the listed follow-ups; run orch.py followups --expire to archive stale entries"
      : "no stale follow-ups";
  if (op === "restore")
    act = n
      ? `restored ${n} follow-up(s)`
      : st.restored
        ? "matching follow-ups are already active"
        : "no archived follow-up matches this ref";
  return [...cap(lines, full), `action: ${act}`];
}
export function resolveDoneOrRekey(
  op: "done" | "rekey",
  vals: ReadonlyMap<string, string>,
  fus: YamlValue[],
  quote: (s: string) => string,
):
  | { ok: true; affected: YamlMap[]; rekeyed: [string, YamlMap][] }
  | { ok: false; message: string; lines: string[] } {
  const isRekey = op === "rekey";
  const source = vals.get(isRekey ? "--rekey" : "--done") ?? "";
  const target = isRekey ? (vals.get("--ref") ?? "") : undefined;
  const selector = vals.get("--entry");
  const entries = fus.filter((f): f is YamlMap => f instanceof Map && f.get("ref") === source);
  const entry =
    selector === undefined && entries.length < 2
      ? entries[0]
      : selector !== undefined
        ? followupSelectors(entries).find(([t]) => t === selector)?.[1]
        : undefined;
  if (entry === undefined && (selector !== undefined || entries.length > 1)) {
    const lines = followupSelectors(entries).map(
      ([t, e]) =>
        `followup: ${followupOrigin(e)}; ${editCmd(vals, isRekey ? "--rekey" : "--done", source, quote, t, target)}`,
    );
    const message =
      entries.length > 0
        ? "choose one follow-up using a listed --entry command"
        : "no follow-up matches this --entry; inspect orch.py followups";
    return { ok: false, message, lines };
  }
  const affected = entry !== undefined ? [entry] : [];
  if (!isRekey || entry === undefined || target === undefined)
    return { ok: true, affected, rekeyed: [] };
  const moved = cloneMap(entry);
  moved.set("ref", target);
  if (fus.some((o) => o instanceof Map && o.get("ref") === target && fkey(o) === fkey(moved)))
    return {
      ok: false,
      message: "clear the conflicting destination follow-up before re-keying",
      lines: [],
    };
  for (let i = 0; i < fus.length; i++) if (fus[i] === entry) fus[i] = moved;
  const dest = fus.filter((f): f is YamlMap => f instanceof Map && f.get("ref") === target);
  return { ok: true, affected, rekeyed: followupSelectors(dest).filter(([, e]) => e === moved) };
}

export function validateArgs(args: {
  vals: ReadonlyMap<string, string>;
  op: string;
}): CommandResult | undefined {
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
