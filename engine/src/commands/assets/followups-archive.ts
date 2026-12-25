// Archive reader/writer and value helpers for native `followups` (#618 K4).
import * as fs from "node:fs";

import { strip, type YamlMap, type YamlValue } from "../../core/yaml.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { pyJsonDumps } from "./approvals-edit.ts";
import { editAssetsTransaction, resolveAssetsTarget } from "./transaction.ts";

const ARCHIVE_NAME = "followups-archive.jsonl";
const ISO_RE = pythonRegex(
  String.raw`^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2}:\d{2})(?:\.\d+)?(Z|[+-]\d{2}:\d{2})?\Z`,
);

export function parentDir(p: string): string {
  const i = p.lastIndexOf("/");
  return i === -1 ? "." : i === 0 ? "/" : p.slice(0, i);
}
export const joinPath = (d: string, n: string): string =>
  d === "/" ? `/${n}` : d.endsWith("/") ? `${d}${n}` : `${d}/${n}`;
export function cloneMap(src: YamlMap): YamlMap {
  const out: YamlMap = new Map();
  for (const [k, v] of src) out.set(k, v);
  return out;
}

export function fmtIso(raw: string): string {
  const m = ISO_RE.exec(strip(raw));
  if (m === null) return `${new Date().toISOString().split(".")[0]}+00:00`;
  return `${m[1]}T${m[2]}${m[3] === undefined || m[3] === "Z" ? "+00:00" : m[3]}`;
}

export function parseMs(v: YamlValue | undefined): number | undefined {
  if (typeof v !== "string") return undefined;
  const s = strip(v);
  if (s === "") return undefined;
  const ms = Date.parse(s.endsWith("Z") ? `${s.slice(0, -1)}+00:00` : s);
  return Number.isNaN(ms) ? undefined : ms;
}

export function followupArchivePath(assetsPath: string): string {
  let real = assetsPath;
  try {
    real = resolveAssetsTarget(assetsPath);
  } catch {
    real = assetsPath;
  }
  const name = real.slice(real.lastIndexOf("/") + 1);
  return joinPath(
    parentDir(real),
    name === "assets.yaml" ? ARCHIVE_NAME : `${name}.${ARCHIVE_NAME}`,
  );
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
  if (Array.isArray(v)) return `[${v.map(canonJson).join(", ")}]`;
  return `{${[...v.keys()]
    .sort()
    .map((k) => `${JSON.stringify(k)}: ${canonJson(v.get(k))}`)
    .join(", ")}}`;
}

export function fkey(e: YamlMap): string {
  const kind = e.get("kind") ?? null;
  const needs = kind === "resume" ? null : (e.get("needs") ?? null);
  return `${canonJson(kind)}|${canonJson(e.get("ref") ?? null)}|${canonJson(needs)}`;
}

export function dateMs(e: YamlMap): number | undefined {
  let best: number | undefined;
  for (const k of ["recorded_at", "after", "seen_at"]) {
    const ms = parseMs(e.get(k));
    if (ms !== undefined && (best === undefined || ms > best)) best = ms;
  }
  return best;
}

function toYaml(raw: unknown): YamlValue {
  if (raw === null || typeof raw !== "object") return raw as YamlValue;
  if (Array.isArray(raw)) return raw.map(toYaml);
  const m: YamlMap = new Map();
  for (const [k, v] of Object.entries(raw)) m.set(k, toYaml(v));
  return m;
}

export function readArchive(path: string): { archived_at: string; followup: YamlMap }[] {
  let text: string;
  try {
    text = fs.readFileSync(path, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw err;
  }
  const rows: { archived_at: string; followup: YamlMap }[] = [];
  for (const line of text.split("\n")) {
    if (strip(line) === "") continue;
    const p: unknown = JSON.parse(line);
    const r =
      p !== null && typeof p === "object" && !Array.isArray(p)
        ? (p as Record<string, unknown>)
        : null;
    const fu = r?.followup;
    if (fu === null || typeof fu !== "object" || Array.isArray(fu))
      throw new Error("repair the follow-up archive");
    rows.push({
      archived_at: typeof r?.archived_at === "string" ? r.archived_at : "",
      followup: toYaml(fu) as YamlMap,
    });
  }
  return rows;
}

export function archiveFollowups(
  path: string,
  stale: readonly YamlMap[],
  nowIso: string,
  argv: readonly string[],
): void {
  if (stale.length === 0) return;
  const rows = readArchive(path);
  const seen = new Set<string>();
  for (const r of rows) seen.add(canonJson(r.followup));
  for (const fu of stale) {
    const k = canonJson(fu);
    if (!seen.has(k)) {
      rows.push({ archived_at: nowIso, followup: fu });
      seen.add(k);
    }
  }
  const body = rows
    .map((r) => {
      const o: YamlMap = new Map();
      o.set("archived_at", r.archived_at);
      o.set("followup", r.followup);
      return `${pyJsonDumps(o)}\n`;
    })
    .join("");
  editAssetsTransaction(path, () => Buffer.from(body, "utf8"), { create: true, argv });
}
