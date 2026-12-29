// Archive reader/writer and value helpers for native `followups` (#618 K4).
import * as fs from "node:fs";
import { dirname } from "node:path";

import { strip, type YamlMap, type YamlValue } from "../../core/yaml.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { readRegularFile } from "../../regular-file.ts";
import { markWrite } from "../../slice-router/wrote.ts";
import {
  floatRepr,
  isDict,
  isList,
  PyFloat,
  PyInt,
  pyJsonLoads,
  type PyJson,
  type PyObject,
} from "../landing/forge/py-json.ts";
import { deferNow } from "../shared/result.ts";
import { pyJsonDumps } from "./approvals-edit.ts";
import { resolveAssetsTarget, type AssetsFileOps } from "./transaction.ts";

const ARCHIVE_NAME = "followups-archive.jsonl";
const ISO_RE = pythonRegex(
  String.raw`^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:[.,](\d+))?)?(Z|[+-]\d{2}:?\d{2})?)?\Z`,
);
const AWARE_ISO_RE = pythonRegex(
  String.raw`^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2}:\d{2})(?:[.,]\d+)?(Z|[+-]\d{2}:?\d{2})\Z`,
);
const pad2 = (n: number): string => String(n).padStart(2, "0");

export const observationNote =
  "note: follow-up dates could not be saved; check assets access and format";
export function readAssetsText(path: string): string | undefined {
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(readRegularFile(path));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT")
      deferNow(`assets unreadable: ${(err as Error).message}`);
  }
  return undefined;
}
export function cloneMap(src: YamlMap): YamlMap {
  const out: YamlMap = new Map();
  src.forEach((v, k) => out.set(k, v));
  return out;
}
function localIso(d: Date): string {
  const off = -d.getTimezoneOffset();
  const abs = Math.abs(off);
  const tz = `${off >= 0 ? "+" : "-"}${pad2(Math.trunc(abs / 60))}:${pad2(abs % 60)}`;
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}T${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}${tz}`;
}
export function followupClock(raw: string | undefined): { nowIso: string; nowMs: number } {
  if (raw === undefined || raw === "") {
    const now = new Date();
    return { nowIso: localIso(now), nowMs: now.getTime() };
  }
  const m = AWARE_ISO_RE.exec(strip(raw));
  if (m === null) deferNow("naive, date-only, or non-ISO --now");
  const zone = m[3] ?? "";
  const offset =
    zone === "Z" || zone === "-0000" || zone === "-00:00"
      ? "+00:00"
      : zone.length === 5
        ? zone.slice(0, 3) + ":" + zone.slice(3)
        : zone;
  const nowMs = parseMs(m[0]);
  if (nowMs === undefined) deferNow("invalid followup timestamp");
  return { nowIso: `${m[1]}T${m[2]}${offset}`, nowMs };
}
function parseMs(v: YamlValue | undefined): number | undefined {
  if (v === undefined || v === null || v === "") return undefined;
  if (typeof v !== "string") deferNow("non-string followup timestamp");
  const m = ISO_RE.exec(v);
  if (m === null) deferNow("unmodeled followup timestamp");
  const [y, mo, da] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const [h, mi, s] = [Number(m[4] ?? "0"), Number(m[5] ?? "0"), Number(m[6] ?? "0")];
  const d = new Date(0);
  d.setUTCFullYear(y, mo - 1, da);
  d.setUTCHours(h, mi, s);
  if (
    y === 0 ||
    d.getUTCFullYear() !== y ||
    d.getUTCMonth() !== mo - 1 ||
    d.getUTCDate() !== da ||
    h > 23 ||
    mi > 59 ||
    s > 59
  )
    deferNow("invalid followup timestamp");
  const fraction = Number((m[7] ?? "").slice(0, 6).padEnd(6, "0")) / 1000;
  return d.getTime() - timestampOffsetMs(m[8]) + fraction;
}

function timestampOffsetMs(tz: string | undefined): number {
  if (tz === undefined || tz === "Z") return 0;
  const [oh, om] = [Number(tz.slice(1, 3)), Number(tz.slice(-2))];
  if (oh > 23 || om > 59) deferNow("invalid timezone offset");
  return (tz.startsWith("-") ? -1 : 1) * (oh * 60 + om) * 60_000;
}
export function followupArchivePath(assetsPath: string): string {
  let real = assetsPath;
  try {
    real = resolveAssetsTarget(assetsPath);
  } catch {
    real = assetsPath;
  }
  const i = real.lastIndexOf("/");
  const name = real.slice(i + 1);
  return `${i === 0 ? "" : i === -1 ? "." : real.slice(0, i)}/${name === "assets.yaml" ? ARCHIVE_NAME : `${name}.${ARCHIVE_NAME}`}`;
}
export const archiveExists = (path: string): boolean => fs.existsSync(path);

export function offsetMinutes(iso: string): number {
  const zone = iso.slice(-6);
  return (zone.startsWith("-") ? -1 : 1) * (Number(zone.slice(1, 3)) * 60 + Number(zone.slice(4)));
}
export function canonJson(v: YamlValue | undefined): string {
  if (v === undefined || v === null) return "null";
  if (typeof v !== "object") return typeof v === "string" ? JSON.stringify(v) : String(v);
  return Array.isArray(v)
    ? `[${v.map(canonJson).join(", ")}]`
    : `{${[...v.keys()]
        .sort()
        .map((k) => `${JSON.stringify(k)}: ${canonJson(v.get(k))}`)
        .join(", ")}}`;
}
export const fkey = (e: YamlMap): string =>
  `${canonJson(e.get("kind") ?? null)}|${canonJson(e.get("ref") ?? null)}|${canonJson(e.get("kind") === "resume" ? null : (e.get("needs") ?? null))}`;
export function dateMs(e: YamlMap): number | undefined {
  let best: number | undefined;
  for (const k of ["recorded_at", "after", "seen_at"]) {
    const ms = parseMs(e.get(k));
    if (ms !== undefined && (best === undefined || ms > best)) best = ms;
  }
  return best;
}
/** Python `json.dumps(value, ensure_ascii=False)` over a parsed row; `sorted` gives dedup keys. */
function rowJson(v: PyJson, sorted: boolean): string {
  if (v instanceof PyFloat) {
    if (Number.isNaN(v.value)) return "NaN";
    if (!Number.isFinite(v.value)) return v.value > 0 ? "Infinity" : "-Infinity";
    return floatRepr(v.value);
  }
  if (v instanceof PyInt) return v.toString();
  if (typeof v === "string") return pyJsonDumps(v);
  if (isList(v)) return `[${v.map((x) => rowJson(x, sorted)).join(", ")}]`;
  if (!isDict(v)) return String(v);
  const keys = sorted ? [...v.keys()].sort() : [...v.keys()];
  return `{${keys.map((k) => `${pyJsonDumps(k)}: ${rowJson(v.get(k) ?? null, sorted)}`).join(", ")}}`;
}
/** Port of Python `_read_followup_archive`; anything it rejects or we cannot model defers. */
function readArchiveRows(path: string): PyObject[] {
  const info = fs.lstatSync(path, { throwIfNoEntry: false });
  if (info === undefined) return [];
  if (!info.isFile()) deferNow("symlinked or non-regular followup archive");
  let rows: PyJson[];
  try {
    const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
    rows = decoder
      .decode(readRegularFile(path))
      .replaceAll("\r\n", "\n")
      .replaceAll("\r", "\n")
      .split("\n")
      .filter((line) => strip(line) !== "")
      .map((line) => pyJsonLoads(line, false, true));
  } catch {
    deferNow("unreadable or corrupt followup archive");
  }
  return rows.map((row) =>
    isDict(row) && isDict(row.get("followup")) ? row : deferNow("invalid followup archive row"),
  );
}
function archiveValue(value: PyJson): YamlValue {
  if (value instanceof PyFloat || value instanceof PyInt)
    deferNow("archive number cannot be rendered exactly");
  if (isList(value)) return value.map(archiveValue);
  if (isDict(value)) {
    const out: YamlMap = new Map();
    value.forEach((child, key) => out.set(key, archiveValue(child)));
    return out;
  }
  return value;
}
export function restoreEntries(
  path: string,
  active: YamlValue[],
  ref: string,
  nowIso: string,
): { entries: YamlMap[]; found: boolean } {
  const latest = new Map<string, YamlMap>();
  const present = new Set(active.filter((e): e is YamlMap => e instanceof Map).map(fkey));
  for (const source of readArchiveRows(path)) {
    const entry = source.get("followup");
    if (!isDict(entry) || entry.get("ref") !== ref) continue;
    const restored = archiveValue(entry);
    if (!(restored instanceof Map)) deferNow("invalid followup archive row");
    latest.set(fkey(restored), restored);
  }
  const entries: YamlMap[] = [];
  for (const [key, entry] of Array.from(latest)) {
    if (present.has(key)) continue;
    entry.set("recorded_at", nowIso);
    entry.delete("seen_at");
    entries.push(entry);
  }
  return { entries, found: latest.size > 0 };
}
export function buildArchiveBody(
  path: string,
  stale: readonly YamlMap[],
  nowIso: string,
): string | undefined {
  if (stale.length === 0) return undefined;
  const rows = readArchiveRows(path);
  const seen = new Set(rows.map((row) => rowJson(row.get("followup") ?? null, true)));
  const lines = rows.map((row) => `${rowJson(row, false)}\n`);
  for (const fu of stale) {
    const k = canonJson(fu);
    if (seen.has(k)) continue;
    seen.add(k);
    const o: YamlMap = new Map();
    o.set("archived_at", nowIso);
    o.set("followup", fu);
    lines.push(`${pyJsonDumps(o)}\n`);
  }
  return lines.join("");
}
/** Replace the archive atomically. The caller holds the assets lock, as Python does. */
export function writeArchive(
  path: string,
  body: string,
  ops: AssetsFileOps,
  durability: boolean,
): void {
  markWrite(path);
  const staged = ops.writeStaged(dirname(path), Buffer.from(body, "utf8"), durability);
  try {
    ops.rename(staged, path);
  } catch (error) {
    try {
      ops.unlink(staged);
    } catch {
      // The rename error is the one to report.
    }
    throw error;
  }
  if (durability) ops.fsyncDir(dirname(path));
}
