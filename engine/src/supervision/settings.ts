// Assets settings the local tick reads, with Python's defaults: `tick.sources` (llm),
// `tick.stall_minutes` (60), `tick.stall_minutes_by_work_type` ({}), `board.nudge_timezone`
// (UTC; local or an IANA zone), `board.thread_id_max_chars` (200), `board.state_prefixes`, and
// `tick.outbox_max_bytes` (1 MiB; an integer of at least 4096, else a note and the default).
import { preference, preferenceNumber } from "../core/assets.ts";
import type { YamlMap, YamlValue } from "../core/yaml.ts";
import { parseStatePrefixes, type StatePrefixes } from "../plan-catalog/states.ts";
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

/** `_nudge_day`: the date of `ms` in the zone; an unknown zone reads as UTC. */
export function claimDay(ms: number, zone: string): string {
  const date = new Date(ms);
  const two = (value: number) => String(value).padStart(2, "0");
  if (zone === "local")
    return `${date.getFullYear()}-${two(date.getMonth() + 1)}-${two(date.getDate())}`;
  try {
    const format = { timeZone: zone, year: "numeric", month: "2-digit", day: "2-digit" } as const;
    return new Intl.DateTimeFormat("en-CA", format).format(date);
  } catch {
    return date.toISOString().slice(0, 10);
  }
}
