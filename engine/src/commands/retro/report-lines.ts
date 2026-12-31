// The text of the plain retro report: the friction block and the closing decision.
import { deferNow } from "../../commands-retro/types.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { pyShown } from "../assets/probe-text.ts";
import { capped } from "../ledger/audit.ts";
import { truthy } from "./ledger.ts";
import { reportTime } from "./report-inputs.ts";
import type { RetroState } from "./report-state.ts";

const SEVERITIES = ["P0", "P1", "P2", "P3"];
const URGENT = ["P0", "P1"];
const MIN_ROWS = 3;
const HOUR = 3_600_000;
const GAP_HOURS = 6;
const DIGIT = pythonRegex(String.raw`^[0-9]`);

export type Started = { ms: number; display: string; elapsedMicros: number };

/** `_ts` of a retro stamp, naive as UTC and with its fraction; `undefined` without one. */
export function startOf(stamp: unknown, rawNow: string | undefined): Started | undefined {
  if (stamp === undefined || stamp === "?") return undefined;
  if (typeof stamp !== "string" || !DIGIT.test(stamp)) return deferNow("retro start timestamp");
  const { display, now, elapsedMicros } = reportTime(stamp, rawNow);
  return { ms: now - elapsedMicros / 1000, display, elapsedMicros };
}

/** `_shown`: a name of up to 80 code points whole, a longer one cut. */
export const shownName = (repo: string): string => pyShown(repo, 80);

/** `_retro_print_friction`; returns the number of rows whose category is unknown. */
export function frictionLines(
  state: RetroState,
  name: string,
  backlog: string,
  print: (line: string) => void,
): number {
  const rows = state.rows.map(([, row]) => row);
  const linked = rows.filter((row) => Boolean(row.issue)).length;
  const since =
    state.since === undefined ? "the first row (no retro logged)" : `the retro of ${state.since}`;
  print(
    `friction: ${rows.length} new row(s) for ${name} since ${since}` +
      (linked > 0 ? ` | ${linked} already linked` : "") +
      (backlog === "" ? "" : ` | ${backlog}`),
  );
  const categories = new Map<string, number>();
  for (const row of rows) {
    const value = row.category ?? "None";
    if (typeof value !== "string") deferNow("a category that is not text");
    categories.set(value, (categories.get(value) ?? 0) + 1);
  }
  if (rows.length > 0) {
    const counts = SEVERITIES.map(
      (level) => [level, rows.filter((row) => row.severity === level).length] as const,
    );
    print(
      "severity: " +
        counts
          .filter(([, count]) => count > 0)
          .map(([level, count]) => `${level} ${count}`)
          .join(", "),
    );
    const ordered = [...categories].sort(
      ([a, one], [b, two]) => two - one || Buffer.compare(Buffer.from(a), Buffer.from(b)),
    );
    print(
      "category: " +
        capped(
          ordered.map(([c, n]) => `${c} ${n}`),
          10,
          false,
        ).join(", "),
    );
  }
  const unknown = categories.get("unknown") ?? 0;
  if (unknown > 0) print(`unknown: ${unknown}/${rows.length} (${percent(unknown / rows.length)})`);
  return unknown;
}

/** `f"{x:.0%}"`, which rounds an exact half to even. */
function percent(share: number): string {
  const value = share * 100;
  const floor = Math.floor(value);
  const up = value - floor > 0.5 || (value - floor === 0.5 && floor % 2 === 1);
  return `${up ? floor + 1 : floor}%`;
}

/** The last line: what to do about the rows (`show`'s closing branches). */
export function decision(
  state: RetroState,
  rawNow: string | undefined,
  claim: string | undefined,
  name: string,
  found: { audit: string; gates: boolean; tail: string },
): string {
  const { audit, gates, tail } = found;
  if (claim !== undefined)
    return (
      "action: inspect this claim's unlinked friction and reserve each verified group before filing" +
      tail
    );
  const urgent = state.rows.filter(([, row]) => URGENT.includes(row.severity as string)).length;
  const count = state.rows.length;
  if (count >= MIN_ROWS || urgent > 0) {
    const started = startOf(
      truthy(state.marker?.[1].ts) ? state.marker?.[1].ts : state.since,
      rawNow,
    );
    if (started && started.elapsedMicros < GAP_HOURS * HOUR * 1000 && urgent === 0)
      return `action: hold retro until ${until(started)} (minimum gap)${tail}`;
    const why = `${count} new friction row(s)` + (urgent > 0 ? `, ${urgent} P0/P1` : "");
    const since = state.since ?? "the first row";
    return (
      `action: run retro for ${name} (${why}) in a fresh session on a clean worktree at origin/main ` +
      "(T3 Code: run_scheduled_task_now on the repo's retro task), scoped to threads and ledger " +
      `rows since ${since} (references/improvement.md)${tail}`
    );
  }
  const status = `no retro for ${name} yet (${count} new friction row(s), no P0/P1; a retro starts at 3 or any P0/P1)`;
  if (audit === "" && !gates) return `ok: ${status}`;
  const review = gates ? "; review gate clears in the next retro (history --gates)" : "";
  return `action: ${audit === "" ? "" : `${audit}; `}${status}${review}`;
}

/** `isoformat(timespec="minutes")` of the gap's end, in the start's own offset. */
function until(started: Started): string {
  const offset = started.display.slice(-6);
  const minutes = Number(offset.slice(1, 3)) * 60 + Number(offset.slice(4));
  const shift = (offset.startsWith("-") ? -minutes : minutes) * 60_000;
  const at = new Date(started.ms + GAP_HOURS * HOUR + shift);
  if (!(at.getUTCFullYear() <= 9999)) deferNow("a gap past the calendar");
  return at.toISOString().slice(0, 16) + offset;
}
