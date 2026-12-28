// Pure `--needs` and `--after` validation and canonicalization for `defer --user-hold`.
import { pyRepr } from "../core/entry.ts";
import type { YamlMap, YamlValue } from "../core/yaml.ts";
import { pythonRegex } from "../parity/regex.ts";
import * as models from "../reviewer-selection/entry.ts";
import { deferNow } from "./types.ts";

const TIERS = new Set(["T1", "T2", "T3", "T4"]);
const ISO_DATE = pythonRegex(String.raw`^([0-9]{4})-([0-9]{2})-([0-9]{2})\Z`);
const ISO_DT = pythonRegex(
  String.raw`^([0-9]{4})-([0-9]{2})-([0-9]{2})[T ]([0-9]{2}):([0-9]{2})(?::([0-9]{2})(?:\.[0-9]{1,6})?)?(?:Z|([+-])([0-9]{2}):([0-9]{2}))?\Z`,
);
const COMPACT_OR_WEEK_ISO = pythonRegex(String.raw`^[0-9]{4}(?:[0-9]{4}|-?W[0-9]{2})`);

export const yamlStr = (v: YamlValue | undefined): string => (typeof v === "string" ? v : "");

function validCalendarDate(y: number, m: number, d: number): boolean {
  if (m < 1 || m > 12 || d < 1 || d > 31) return false;
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

export function validAfter(raw: string): boolean {
  const s = raw.trim();
  if (s === "") return false;
  const date = ISO_DATE.exec(s);
  if (date !== null) return validCalendarDate(Number(date[1]), Number(date[2]), Number(date[3]));
  const dt = ISO_DT.exec(s);
  if (dt === null)
    return COMPACT_OR_WEEK_ISO.test(s) ? deferNow("--after format needs Python") : false;
  if (!validCalendarDate(Number(dt[1]), Number(dt[2]), Number(dt[3]))) return false;
  if (Number(dt[4]) > 23 || Number(dt[5]) > 59 || Number(dt[6] ?? "0") > 59) return false;
  if (dt[8] !== undefined && (Number(dt[8]) > 23 || Number(dt[9]) > 59)) return false;
  return true;
}

function modelIndex(catalog: models.Catalog) {
  const list = Array.isArray(catalog.get("models")) ? (catalog.get("models") as YamlValue[]) : [];
  const modelsList = list.filter((m): m is YamlMap => m instanceof Map);
  const families = new Set<string>();
  const strengths = new Set<string>();
  const names = new Map<string, string>();
  for (const m of modelsList) {
    const mid = yamlStr(m.get("id"));
    if (mid !== "") names.set(models.norm(mid), mid);
    const name = yamlStr(m.get("name"));
    if (mid !== "" && name !== "") names.set(models.norm(name), mid);
    for (const a of Array.isArray(m.get("aliases")) ? (m.get("aliases") as YamlValue[]) : [])
      if (mid !== "" && yamlStr(a) !== "") names.set(models.norm(yamlStr(a)), mid);
    if (yamlStr(m.get("family")) !== "") families.add(yamlStr(m.get("family")).toLowerCase());
    for (const st of Array.isArray(m.get("strengths")) ? (m.get("strengths") as YamlValue[]) : [])
      if (yamlStr(st) !== "") strengths.add(yamlStr(st).toLowerCase());
  }
  return { modelsList, families, strengths, names };
}

function canonTarget(target: string, idx: ReturnType<typeof modelIndex>): string | null {
  const n = target.trim().toLowerCase();
  if (n === "") return null;
  const hasTier = n.startsWith("tier:");
  const tKey = (hasTier ? n.slice(5) : n).toUpperCase();
  if (TIERS.has(tKey)) return hasTier ? `tier:${tKey}` : tKey;
  if (n.startsWith("family:")) return idx.families.has(n.slice(7)) ? n : null;
  return idx.families.has(n) || idx.strengths.has(n) ? n : (idx.names.get(models.norm(n)) ?? null);
}

function dueNote(target: string, list: YamlMap[]): string | null {
  const m = list.find((x) => models.norm(yamlStr(x.get("id"))) === models.norm(target));
  if (m === undefined) return null;
  const emerg = m.get("cost") === "emergency";
  const unrated = m.get("rating") === "unrated";
  if (emerg && !unrated) return `note: --needs ${target} requires an active emergency approval`;
  const why = emerg ? "an emergency model" : unrated ? "unrated" : null;
  return why === null
    ? null
    : `note: --needs ${target} is ${why}, so this follow-up never becomes due; name a tier or a rated model instead`;
}

function matchGroup(prov: YamlMap, raw: string): YamlMap | null {
  const list = Array.isArray(prov.get("groups")) ? (prov.get("groups") as YamlValue[]) : [];
  const valid = list.filter((g): g is YamlMap => g instanceof Map && yamlStr(g.get("name")) !== "");
  const gn = models.norm(raw);
  const low = raw.trim().toLowerCase();
  return (
    valid.find((g) => models.norm(yamlStr(g.get("name"))) === gn) ??
    valid.find((g) => yamlStr(g.get("name")).toLowerCase().includes(low)) ??
    null
  );
}

export type NeedsResult = { canon?: string; notes: string[]; error?: string };

function resolveGroup(
  prov: YamlMap | undefined,
  canonPid: string,
  grpRaw: string,
): { grp: string } | { error: string } {
  if (prov === undefined) return { grp: grpRaw };
  const g = matchGroup(prov, grpRaw);
  return g === null
    ? { error: `unknown quota group ${pyRepr(grpRaw)} for provider ${pyRepr(canonPid)} in --needs` }
    : { grp: yamlStr(g.get("name")) };
}

function validateProviderNeeds(
  s: string,
  idx: ReturnType<typeof modelIndex>,
  assets: YamlMap | null,
): NeedsResult {
  const parts = s
    .slice(9)
    .split("/")
    .map((p) => p.trim())
    .filter((p) => p !== "");
  if (parts.length !== 2 && parts.length !== 3)
    return {
      notes: [],
      error: `invalid --needs ${pyRepr(s)} (expected provider:<id>/<tier|model> or provider:<id>/<group>/<tier>)`,
    };
  const notes: string[] = [];
  const pidRaw = parts[0] ?? "";
  const list = Array.isArray(assets?.get("providers"))
    ? (assets.get("providers") as YamlValue[])
    : [];
  const prov = list.find(
    (p): p is YamlMap =>
      p instanceof Map &&
      yamlStr(p.get("id")) !== "" &&
      models.norm(yamlStr(p.get("id"))) === models.norm(pidRaw),
  );
  if (prov === undefined && list.some((p) => p instanceof Map && p.has("aliases")))
    deferNow("provider alias in --needs");
  const canonPid = prov === undefined ? pidRaw : yamlStr(prov.get("id"));
  if (prov === undefined)
    notes.push(`note: provider ${pidRaw} is not in assets.yaml (unlisted providers default to ok)`);
  let grp: string | null = null;
  let rawTarget = parts[1] ?? "";
  if (parts.length === 3) {
    const resolved = resolveGroup(prov, canonPid, parts[1] ?? "");
    if ("error" in resolved) return { notes, error: resolved.error };
    grp = resolved.grp;
    rawTarget = parts[2] ?? "";
  }
  const target = canonTarget(rawTarget, idx);
  if (target === null)
    return {
      notes,
      error: `unknown target ${pyRepr(rawTarget)} in --needs (expected a tier T1-T4, model id, family, or strength)`,
    };
  const note = dueNote(target, idx.modelsList);
  if (note !== null) notes.push(note);
  return {
    canon:
      grp === null ? `provider:${canonPid}/${target}` : `provider:${canonPid}/${grp}/${target}`,
    notes,
  };
}

export function validateNeeds(
  needs: string,
  catalog: models.Catalog,
  assets: YamlMap | null,
  hasAfter: boolean,
): NeedsResult {
  const s = needs.trim();
  const low = s.toLowerCase();
  if (low === "any" || low === "*")
    return hasAfter
      ? { canon: s, notes: [] }
      : {
          notes: [],
          error: "--needs 'any' requires --after <ISO> (otherwise the hold is immediately due)",
        };
  const idx = modelIndex(catalog);
  if (low.startsWith("provider:")) return validateProviderNeeds(s, idx, assets);
  const target = canonTarget(s, idx);
  if (target === null)
    return {
      notes: [],
      error: `unknown --needs ${pyRepr(s)} (expected provider:<id>/<tier>, tier T1-T4, family, strength, or catalog model id)`,
    };
  const note = dueNote(target, idx.modelsList);
  return { canon: target, notes: note === null ? [] : [note] };
}
