// Assets settings the local tick reads, with Python's defaults: `tick.sources` (llm),
// `tick.stall_minutes` (60), `tick.stall_minutes_by_work_type` ({}), `board.nudge_timezone`
// (UTC; local or an IANA zone), `board.thread_id_max_chars` (200), `board.state_prefixes`, and
// `tick.outbox_max_bytes` (1 MiB; an integer of at least 4096, else a note and the default).
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";

import { scopeState, type Scope } from "../circuit/quota-status.ts";
import { preference, preferenceNumber } from "../core/assets.ts";
import type { YamlMap, YamlValue } from "../core/yaml.ts";
import { pythonRegex } from "../parity/regex.ts";
import { parseStatePrefixes, type StatePrefixes } from "../plan-catalog/states.ts";
import { isArgv, type CommandSettings } from "./adapter-command.ts";
import type { StallLimits } from "./model.ts";
import { consultsLocal, tickSources, type TickSources } from "./sources.ts";

export interface TickSettings {
  sources: TickSources;
  /** Setting problems to show, each with the value used instead. */
  notes: string[];
  /** The sources include `local`, so the local tick runs. */
  local: boolean;
  stall: StallLimits;
  zone: string;
  maxChars: number;
  statePrefixes: StatePrefixes;
  /** `tick.outbox_max_bytes`: the outbox rotates to `.1` once it holds this many bytes. */
  outboxBytes: number;
}

const plain = (value: YamlValue | undefined): unknown =>
  value instanceof Map
    ? Object.fromEntries([...value].map(([key, entry]) => [key, plain(entry)]))
    : Array.isArray(value)
      ? value.map(plain)
      : value;

function stall(assets: YamlMap): StallLimits {
  const byType = plain(preference(assets, "tick.stall_minutes_by_work_type"));
  const entries = typeof byType === "object" && byType !== null ? Object.entries(byType) : [];
  return {
    minutes: preferenceNumber(assets, "tick.stall_minutes", 60),
    byWorkType: Object.fromEntries(
      entries.flatMap(([key, value]) =>
        typeof value === "number" && Number.isSafeInteger(value) && value > 0
          ? [[key, value] as const]
          : [],
      ),
    ),
  };
}

function prefixes(assets: YamlMap): StatePrefixes {
  const custom = plain(preference(assets, "board.state_prefixes"));
  try {
    return parseStatePrefixes(custom === undefined ? undefined : JSON.stringify(custom ?? {}));
  } catch {
    return parseStatePrefixes(undefined);
  }
}

const OUTBOX_BYTES = 1024 * 1024;

function toScope(entry: YamlMap): Scope {
  const str = (key: string) => {
    const val = entry.get(key);
    return typeof val === "string" ? val : undefined;
  };
  const status = str("status");
  const exhaustedUntil = str("exhausted_until");
  const resetsAt = str("resets_at");
  const rawWindows = entry.get("windows");
  const windows: NonNullable<Scope["windows"]> | undefined = Array.isArray(rawWindows)
    ? rawWindows
        .filter((w): w is YamlMap => w instanceof Map)
        .map((w): NonNullable<Scope["windows"]>[number] => {
          const wStatus = w.get("status");
          const wResetsAt = w.get("resets_at");
          return {
            ...(typeof wStatus === "string" ? { status: wStatus } : {}),
            ...(typeof wResetsAt === "string" ? { resets_at: wResetsAt } : {}),
          };
        })
    : undefined;
  return {
    ...(status === undefined ? {} : { status }),
    ...(exhaustedUntil === undefined ? {} : { exhausted_until: exhaustedUntil }),
    ...(resetsAt === undefined ? {} : { resets_at: resetsAt }),
    ...(windows === undefined ? {} : { windows }),
  };
}

function expiredFollowup(entry: YamlMap, assets: YamlMap, nowMs: number): boolean {
  const raw = preference(assets, "followups.expire_after_days");
  const days = typeof raw === "number" && Number.isSafeInteger(raw) && raw >= 0 ? raw : 7;
  if (days === 0) return false;
  let latest: number | undefined;
  for (const key of ["recorded_at", "after", "seen_at"]) {
    const val = entry.get(key);
    const ms = typeof val === "string" ? Date.parse(val) : Number.NaN;
    if (!Number.isNaN(ms) && (latest === undefined || ms > latest)) latest = ms;
  }
  return latest !== undefined && nowMs - latest > days * 86_400_000;
}

/** Pending `followups[].ref` strings where `kind === "resume"` in `assets.yaml`, skipping expired ones. */
export function pendingResumeRefs(assets: YamlMap, nowMs?: number): Set<string> {
  const followups = assets.get("followups");
  const refs = new Set<string>();
  if (!Array.isArray(followups)) return refs;
  for (const raw of followups) {
    if (!(raw instanceof Map) || raw.get("kind") !== "resume") continue;
    if (nowMs !== undefined && expiredFollowup(raw, assets, nowMs)) continue;
    const ref = raw.get("ref");
    if (typeof ref === "string" && ref.trim() !== "") refs.add(ref.trim());
  }
  return refs;
}

/** True when at least one usable configured provider (not avoid, not blocked pay_per_use) is not exhausted. */
export function hasAvailableProvider(assets: YamlMap, nowMs: number): boolean {
  const providers = assets.get("providers");
  if (!Array.isArray(providers) || providers.length === 0) return false;
  const ppu = preference(assets, "pay_per_use") ?? "never";
  const ppuBlocked = ppu === "never" || ppu === "ask";
  for (const raw of providers) {
    if (!(raw instanceof Map)) continue;
    if (raw.get("policy") === "avoid") continue;
    if (raw.get("pay_per_use") === true && ppuBlocked) continue;
    if (scopeState(toScope(raw), nowMs).status === "exhausted") continue;
    const groups = raw.get("groups");
    if (Array.isArray(groups) && groups.length > 0) {
      if (
        groups.some(
          (g) =>
            g instanceof Map &&
            g.get("policy") !== "avoid" &&
            scopeState(toScope(g), nowMs).status !== "exhausted",
        )
      )
        return true;
      continue;
    }
    return true;
  }
  return false;
}

function commandSetting(assets: YamlMap, kind: "snapshot" | "delivery"): CommandSettings {
  const value = preference(assets, `supervision.${kind}_command`);
  if (value === undefined || value === null) return { command: undefined, invalid: undefined };
  if (Array.isArray(value) && isArgv(value))
    return { command: value.filter((arg) => typeof arg === "string"), invalid: undefined };
  const reason = `set preferences.supervision.${kind}_command to a list of 1 to 32 non-empty printable strings; no shell is used`;
  return { command: undefined, invalid: { code: `${kind}-command-invalid`, reason } };
}

export interface SupervisionSettings {
  snapshot: CommandSettings;
  delivery: CommandSettings;
}

/** Every `preferences.supervision.*` key the engine reads for the supervisor, in one place. */
export function supervisionSettings(assets: YamlMap): SupervisionSettings {
  return {
    snapshot: commandSetting(assets, "snapshot"),
    delivery: commandSetting(assets, "delivery"),
  };
}

function outboxBytes(assets: YamlMap): number | undefined {
  const value = preference(assets, "tick.outbox_max_bytes") ?? OUTBOX_BYTES;
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 4096
    ? value
    : undefined;
}

export function tickSettings(assets: YamlMap): TickSettings {
  const zone = preference(assets, "board.nudge_timezone");
  const sources = tickSources(assets);
  const outbox = outboxBytes(assets);
  const notes = sources.note === undefined ? [] : [sources.note];
  if (outbox === undefined)
    notes.push(`tick.outbox_max_bytes must be an integer of at least 4096; using ${OUTBOX_BYTES}`);
  return {
    sources,
    notes,
    local: consultsLocal(sources),
    stall: stall(assets),
    zone: typeof zone === "string" ? zone : "UTC",
    maxChars: preferenceNumber(assets, "board.thread_id_max_chars", 200),
    statePrefixes: prefixes(assets),
    outboxBytes: outbox ?? OUTBOX_BYTES,
  };
}

const OFFSET_ZONE = pythonRegex(String.raw`^([+-])([0-9]{2}):?([0-9]{2})\Z`);
const IANA_ZONE = pythonRegex(String.raw`^[A-Za-z0-9._+-]+(?:/[A-Za-z0-9._+-]+)*\Z`);
const ISO_DAY = pythonRegex(String.raw`^[0-9]{4}-[0-9]{2}-[0-9]{2}\Z`);

function validIanaZone(zone: string): boolean {
  return IANA_ZONE.test(zone) && zone.split("/").every((part) => part !== "." && part !== "..");
}

/** `_nudge_day`: the date of `ms` in the zone; an unknown zone reads as UTC. */
export function claimDay(ms: number, zone: string): string {
  const date = new Date(ms);
  const utc = date.toISOString().slice(0, 10);
  if (zone === "UTC" || zone === "Etc/UTC" || zone === "Z") return utc;
  if (zone === "local") {
    const two = (value: number) => String(value).padStart(2, "0");
    return `${date.getFullYear()}-${two(date.getMonth() + 1)}-${two(date.getDate())}`;
  }
  const offset = OFFSET_ZONE.exec(zone);
  if (offset !== null) {
    const hours = Number(offset[2]);
    const minutes = Number(offset[3]);
    if (hours > 23 || minutes > 59) return utc;
    const shift = (offset[1] === "-" ? -1 : 1) * (hours * 60 + minutes) * 60_000;
    return new Date(ms + shift).toISOString().slice(0, 10);
  }
  if (!validIanaZone(zone) || !existsSync(`/usr/share/zoneinfo/${zone}`)) return utc;
  const seconds = Math.floor(ms / 1000);
  const args =
    process.platform === "darwin"
      ? ["-r", String(seconds), "+%Y-%m-%d"]
      : ["-d", `@${seconds}`, "+%Y-%m-%d"];
  const result = spawnSync("date", args, {
    encoding: "utf8",
    env: { TZ: zone, LC_ALL: "C", PATH: "/usr/bin:/bin" },
  });
  const out = result.status === 0 ? result.stdout.trim() : "";
  return ISO_DAY.test(out) ? out : utc;
}
