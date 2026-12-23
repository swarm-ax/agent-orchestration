import { retention, type Row } from "../../host/ledger.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { sortedText } from "../landing/forge/py-value.ts";
import { deferNow } from "../shared/result.ts";
import { gateLabel, gateRepoLabel, instant } from "./gate-rows.ts";

const MANUAL = ["followups-done", "exception", "association", "override", "unchanged"];
const RESOLUTIONS: ReadonlyMap<string, "auto" | "manual" | "unclassified"> = new Map([
  ["resolved-changed", "auto"],
  ["resolved-unclassified", "unclassified"],
  ...MANUAL.map((name): [string, "manual"] => [`resolved-${name}`, "manual"]),
]);
const ASCII = pythonRegex(String.raw`^[\x00-\x7f]*\Z`);
const TIE = pythonRegex(String.raw`^\d\.\d{5}50*e`);
const TRAILING = pythonRegex(String.raw`\.?0+\Z`);

type Count = "holds" | "auto" | "manual" | "unchanged" | "unclassified";
export type GateMetrics = Record<Count, number> & { waits: number[] };
type Routes = ReadonlyMap<string, string>; // `retro_routes`: component to repository

/** "" and an empty map filter nothing; `since` is in microseconds since the epoch. */
export type GateFilter = { since: number | null; repo: string; ref: string; routes: Routes };

function matchesRetro(row: Row, repo: string, routes: Routes): boolean {
  if (repo === "") return deferNow("retro routes without a repository");
  const component = row["component"];
  const target = typeof component === "string" ? routes.get(component) : undefined;
  if (target === undefined || target === "")
    return String(row["ref"]).startsWith(`${gateRepoLabel(repo)}/`);
  if (!ASCII.test(target + repo)) deferNow("non-ASCII repository casefold");
  return target.toLowerCase() === repo.toLowerCase();
}

type Entry = { gate: string; item: string; reason: string; micros: number };

/** A dated gate row under `prefix` whose item is `label` (each "" keeps all). */
function entryOf(row: Row, prefix: string, label: string): Entry | undefined {
  const { gate, ref: item, reason } = row;
  const stamp = row["event"] === "gate" ? instant(row["ts"]) : undefined;
  if (stamp?.offset !== true || typeof gate !== "string" || typeof reason !== "string") return;
  if (typeof item !== "string" || !item.startsWith(prefix)) return;
  const slash = item.indexOf("/");
  if (label !== "" && (slash < 0 ? "" : item.slice(slash + 1)) !== label) return;
  return { gate, item, reason, micros: stamp.micros };
}

export function gateStats(rows: Iterable<Row>, filter: GateFilter): Map<string, GateMetrics> {
  const stats = new Map<string, GateMetrics>();
  const pending = new Map<string, number>();
  const keep = retention();
  const { since, repo, ref, routes } = filter;
  const prefix = repo === "" || routes.size > 0 ? "" : `${gateRepoLabel(repo)}/`;
  const label = ref === "" ? "" : gateLabel(ref);
  for (const row of rows) {
    const entry = entryOf(row, prefix, label);
    if (entry === undefined) continue;
    const { gate, item, reason, micros } = entry;
    const key = JSON.stringify([gate, item]);
    const outcome = RESOLUTIONS.get(reason);
    const held = pending.get(key);
    if (outcome !== undefined) {
      if (pending.delete(key)) keep(-key.length);
      const metrics = stats.get(gate);
      if (held === undefined || (since !== null && held < since) || !metrics) continue;
      metrics[outcome]++;
      if (reason === "resolved-unchanged") metrics.unchanged++;
      metrics.waits.push(Math.max(0, (micros - held) / 1e6));
    } else if (held === undefined) {
      if (routes.size > 0 && !matchesRetro(row, repo, routes)) continue;
      keep(key.length);
      pending.set(key, micros);
      if (since !== null && micros < since) continue;
      const zero = { holds: 0, auto: 0, manual: 0, unchanged: 0, unclassified: 0 };
      const metrics = stats.get(gate) ?? { ...zero, waits: [] };
      stats.set(gate, metrics);
      metrics.holds++;
    }
  }
  return stats;
}

/** `format(value, "g")` for a percentage or a wait; an exact tie rounds differently here, so it defers. */
function general(value: number): string {
  if (value === 0) return "0";
  if (TIE.test(value.toExponential(20))) deferNow("tie in a rounded number");
  const [mantissa = "", power = "0"] = value.toExponential(5).split("e");
  const exponent = Number(power);
  const trim = (text: string) => (text.includes(".") ? text.replace(TRAILING, "") : text);
  if (exponent >= -4 && exponent < 6) return trim(value.toFixed(5 - exponent));
  const power10 = `${exponent < 0 ? "-" : "+"}${String(Math.abs(exponent)).padStart(2, "0")}`;
  return `${trim(mantissa)}e${power10}`;
}

export function reportGateFriction(
  stats: ReadonlyMap<string, GateMetrics>,
  config: { gate_manual_clear_ratio: number; gate_min_resolved: number },
  print: (line: string) => void,
): boolean {
  let flagged = false;
  const threshold = config.gate_manual_clear_ratio;
  for (const gate of sortedText(stats.keys())) {
    const { manual, auto } = stats.get(gate) as GateMetrics;
    const resolved = manual + auto;
    if (resolved >= config.gate_min_resolved && manual / resolved > threshold) {
      const shares = `${general((100 * manual) / resolved)}% > ${general(100 * threshold)}%`;
      print(`gate friction: ${gate} manual clears ${manual}/${resolved} (${shares})`);
      flagged = true;
    }
  }
  return flagged;
}

function median(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const half = Math.floor(sorted.length / 2);
  const upper = sorted[half] as number;
  return sorted.length % 2 === 1 ? upper : ((sorted[half - 1] as number) + upper) / 2;
}

/** What `history --gates` prints for `stats` (`_gate_history`). */
export function gateLines(stats: ReadonlyMap<string, GateMetrics>): string[] {
  const lines = sortedText(stats.keys()).map((gate) => {
    const { holds, auto, manual, unchanged, unclassified, waits } = stats.get(gate) as GateMetrics;
    const wait = waits.length > 0 ? `${general(median(waits))}s` : "n/a";
    const same = unchanged > 0 ? ` (${unchanged} unchanged-input)` : "";
    const unknown = unclassified > 0 ? `, unclassified ${unclassified}` : "";
    const open = holds - auto - manual - unclassified;
    return `${gate}: holds ${holds}, auto-resolved ${auto}, manually cleared ${manual}${same}${unknown}, open ${open}, median wait ${wait}`;
  });
  // Python cannot print a lone surrogate.
  if (!lines.every((line) => line.isWellFormed())) deferNow("lone surrogate");
  lines.push(stats.size > 0 ? "ok: gate history" : "ok: no gate holds in this window");
  return lines;
}
