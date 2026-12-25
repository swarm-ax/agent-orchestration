// Archive reader/writer and value helpers for native `followups` (#618 K4).
import * as fs from "node:fs";

import type { YamlMap, YamlValue } from "../../core/yaml.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { deferNow } from "../shared/result.ts";
import { pyJsonDumps } from "./approvals-edit.ts";
import { editAssetsTransaction, resolveAssetsTarget } from "./transaction.ts";

const ARCHIVE_NAME = "followups-archive.jsonl";
const ISO_RE = pythonRegex(
  String.raw`^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?(Z|[+-]\d{2}:\d{2})?)?\Z`,
);
const AWARE_ISO_RE = pythonRegex(
  String.raw`^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2}:\d{2})(?:\.\d+)?(Z|[+-]\d{2}:\d{2})\Z`,
);
const pad2 = (n: number): string => String(n).padStart(2, "0");

export function cloneMap(src: YamlMap): YamlMap {
  const out: YamlMap = new Map();
  for (const [k, v] of src) out.set(k, v);
  return out;
}
function localIso(d: Date): string {
  const off = -d.getTimezoneOffset();
  const abs = Math.abs(off);
  const tz = `${off >= 0 ? "+" : "-"}${pad2(Math.trunc(abs / 60))}:${pad2(abs % 60)}`;
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}T${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}${tz}`;
}
export function fmtIso(raw: string | undefined): string {
  if (raw === undefined || raw === "") return localIso(new Date());
  const m = AWARE_ISO_RE.exec(raw);
  if (m === null) deferNow("naive, date-only, or non-ISO --now");
  const iso = `${m[1]}T${m[2]}${m[3] === "Z" ? "+00:00" : m[3]}`;
  parseMs(iso);
  return iso;
}
export function parseMs(v: YamlValue | undefined): number | undefined {
  if (v === undefined || v === null || v === "") return undefined;
  if (typeof v !== "string") deferNow("non-string followup timestamp");
  const m = ISO_RE.exec(v);
  if (m === null) deferNow("unmodeled followup timestamp");
  const [y, mo, da] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const [h, mi, s] = [Number(m[4] ?? "0"), Number(m[5] ?? "0"), Number(m[6] ?? "0")];
  const utc = Date.UTC(y, mo - 1, da, h, mi, s);
  const d = new Date(utc);
  if (
    d.getUTCFullYear() !== y ||
    d.getUTCMonth() !== mo - 1 ||
    d.getUTCDate() !== da ||
    h > 23 ||
    mi > 59 ||
    s > 59
  )
    deferNow("invalid followup timestamp");
  const tz = m[7];
  if (tz === undefined || tz === "Z") return utc;
  const [oh, om] = [Number(tz.slice(1, 3)), Number(tz.slice(4, 6))];
  if (oh > 23 || om > 59) deferNow("invalid timezone offset");
  return utc - (tz.startsWith("-") ? -1 : 1) * (oh * 60 + om) * 60_000;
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
export function displayText(v: YamlValue | undefined, limit: number): string {
  const raw =
    typeof v === "string" ? v : typeof v === "number" || typeof v === "boolean" ? String(v) : "?";
  let out = "";
  for (const ch of raw) {
    const c = ch.codePointAt(0) ?? 0;
    out += (c >= 0x20 && c < 0x7f) || c >= 0xa0 ? ch : " ";
  }
  return out.length <= limit ? out : `${out.slice(0, limit - 1)}…`;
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
function checkArchiveTarget(path: string): void {
  if (fs.lstatSync(path, { throwIfNoEntry: false }) !== undefined)
    deferNow("existing or symlinked followup archive");
}
export function buildArchiveBody(
  path: string,
  stale: readonly YamlMap[],
  nowIso: string,
): string | undefined {
  if (stale.length === 0) return undefined;
  checkArchiveTarget(path);
  const seen = new Set<string>();
  const lines: string[] = [];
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
export function writeArchiveBody(path: string, body: string, argv: readonly string[]): void {
  editAssetsTransaction(path, () => Buffer.from(body, "utf8"), { create: true, argv });
}
