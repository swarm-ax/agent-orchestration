import { deferNow, refuseLedger } from "../../commands-retro/types.ts";
// The ledger side of `log --event retro`: `_retro_state`, `_retro_events` and what
// makes Python print a line instead of opening a retro.
import { preference } from "../../core/entry.ts";
import { pythonRegex } from "../../parity/regex.ts";
import type { PyJson, PyObject } from "../landing/forge/py-json.ts";
import { pyTruthy } from "../landing/forge/py-value.ts";
import { flagStamp } from "../ledger/clock.ts";
import type { LogAssets } from "../ledger/log-assets.ts";
import { reviewEntries, type Entry } from "../review/ledger-read.ts";
import { forgeRepo } from "./route.ts";
import type { Config } from "./start-config.ts";

const MIN_ROWS = 3;
const HOUR = 3_600_000;
const START_TIMEOUT = 6 * HOUR;
const STAMP = pythonRegex(
  String.raw`^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(Z|[+-][0-9]{2}:[0-9]{2})?\Z`,
);
const DIGIT = pythonRegex(String.raw`^[0-9]`);
const PRINTED = pythonRegex(String.raw`^[\x20-\x7e]*\Z`);
// An alias key `_repo_key` leaves alone: printable, no separator, no outer space.
const PLAIN_ALIAS = pythonRegex(String.raw`^[!-.0-\[\]-~](?:[ -.0-\[\]-~]*[!-.0-\[\]-~])?\Z`);

/** `component_routes`: the `skill:NAME` components whose friction belongs to an approved repo. */
export function routesOf(
  assets: Pick<LogAssets, "assets" | "repoKey">,
): ReadonlyMap<string, string> {
  const listed = preference(assets.assets, "retro.upstream_auto");
  const given = Array.isArray(listed) ? listed : [];
  const approved = given
    .map((repo) => (typeof repo === "string" ? forgeRepo(repo) : undefined))
    .filter((repo) => repo !== undefined);
  const routes = new Map<string, string>();
  if (approved.length === 0 || approved.length !== given.length) return routes;
  const aliases = preference(assets.assets, "ledger.repo_aliases");
  const canonical = new Map<string, string>();
  for (const old of aliases instanceof Map ? aliases.keys() : []) {
    const name = String(old).toLowerCase();
    if (!PLAIN_ALIAS.test(name) || canonical.has(name)) deferNow("routed aliases need Python");
    canonical.set(name, assets.repoKey(String(old)));
  }
  for (const repo of approved) {
    const name = repo.slice(repo.indexOf("/") + 1);
    routes.set(`skill:${name}`, canonical.get(name) ?? name);
  }
  return routes;
}

type Friction = { line: number; severity: PyJson | undefined };
type Marker = { line: number; ts: PyJson | undefined; claim: PyJson | undefined };
export type State = {
  marker: Marker | undefined;
  since: PyJson | undefined;
  rows: Friction[];
  /** `_retro_filings`: the latest filing of each reference. */
  filings: Map<string, PyObject>;
};

/** Python `==` of two claims, which are strings or absent. */
export function sameClaim(open: PyJson | undefined, closing: PyJson | undefined): boolean {
  const [one, two] = [open ?? null, closing ?? null];
  if ([one, two].every((claim) => claim === null || typeof claim === "string")) return one === two;
  return refuseLedger("recorded retro claims must be text");
}

/** `set(row["deferred"] or [])`: the friction lines a closing row keeps. */
function retained(row: PyObject): ReadonlySet<number> {
  return new Set(lineNumbers(row.get("deferred")));
}

function lineNumbers(value: PyJson | undefined): number[] {
  if (value === undefined || !pyTruthy(value)) return [];
  if (!Array.isArray(value)) return refuseLedger("invalid friction line numbers");
  // Copied one by one: a native build cannot convert the list in place.
  const lines: number[] = [];
  for (const line of value) {
    if (typeof line !== "number" || !Number.isSafeInteger(line))
      return refuseLedger("invalid friction line numbers");
    lines.push(line);
  }
  return lines;
}

type StateReader = { add: (entry: Entry) => void; state: () => State };

/** `_retro_state` and `_retro_events` in one pass over the rows given to `add`, in ledger order. */
function stateReader(repo: string, routes: ReadonlyMap<string, string>): StateReader {
  let marker: Marker | undefined;
  let since: PyJson | undefined;
  let rows: Friction[] = [];
  let atStart = 0;
  const filings = new Map<string, PyObject>();
  const add = ([pos, row]: Entry): void => {
    const event = row.get("event");
    if (event === "retro" && row.get("repo") === repo) {
      if (row.get("phase") === "start") {
        marker = { line: pos + 1, ts: row.get("ts"), claim: row.get("claim") };
        atStart = rows.length;
      } else if (sameClaim(marker?.claim, row.get("claim"))) {
        since = [marker?.ts, row.get("ts")].find((ts) => ts !== undefined && pyTruthy(ts)) ?? "?";
        const kept = retained(row);
        rows = marker
          ? [...rows.slice(0, atStart).filter((r) => kept.has(r.line)), ...rows.slice(atStart)]
          : [];
        marker = undefined;
      }
    } else if (event === "friction" && !pyTruthy(row.get("signature") ?? null)) {
      const component = row.get("component");
      const target = typeof component === "string" ? routes.get(component) : undefined;
      const matches =
        target !== undefined
          ? target.toLowerCase() === repo.toLowerCase()
          : row.get("repo") === repo;
      if (matches) rows.push({ line: pos + 1, severity: row.get("severity") });
    } else if (event === "filing" && row.get("repo") === repo) {
      const ref = row.get("ref");
      if (typeof ref === "string") filings.set(ref, row);
    }
  };
  return { add, state: () => ({ marker, since, rows, filings }) };
}

/** The retro state of the ledger at `path`, streamed. */
export function stateOf(path: string, repo: string, routes: ReadonlyMap<string, string>): State {
  const reader = stateReader(repo, routes);
  const events = ["retro", "friction", "filing"];
  for (const entry of reviewEntries(path, { events, strict: false })) reader.add(entry);
  return reader.state();
}

/** The retro state of ledger rows already read. */
export function stateFrom(
  entries: readonly Entry[],
  repo: string,
  routes: ReadonlyMap<string, string>,
): State {
  const reader = stateReader(repo, routes);
  for (const entry of entries) reader.add(entry);
  return reader.state();
}

/** `routed_issues`: the issues filed upstream under `claim`, as Python prints them. */
export function routedIssues(ledger: string, repo: string, claim: string): string[] {
  const found = new Set<string>();
  for (const [, row] of reviewEntries(ledger, { events: ["retro-upstream"], strict: false })) {
    if (row.get("event") !== "retro-upstream") continue;
    const issue = row.get("issue");
    if (row.get("repo") !== repo || row.get("claim") !== claim || typeof issue !== "string")
      continue;
    if (!PRINTED.test(issue)) refuseLedger("routed issue contains non-ASCII text");
    found.add(issue.replace("https://github.com/", "https://redirect.github.com/"));
  }
  return [...found].sort();
}

type Time = { ms: number; stamp: string };

/** `_ts`: the instant of a stored timestamp; `undefined` where Python cannot parse one. */
export function timeOf(value: PyJson | undefined): Time | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string") return refuseLedger("retro timestamp must be text");
  const match = STAMP.exec(value);
  if (match === null) return DIGIT.test(value) ? deferNow("a timestamp needs Python") : undefined;
  const stamp = flagStamp(match[1] === undefined ? `${value}Z` : value);
  return { ms: Date.parse(stamp), stamp };
}

/** `_retro_linked_rows`: the friction lines a live filing already holds. */
function occupied(
  filings: ReadonlyMap<string, PyObject>,
  closed: ReadonlySet<string>,
  now: number,
): ReadonlySet<number> {
  const lines = new Set<number>();
  for (const row of filings.values()) {
    if (pyTruthy(row.get("released") ?? null)) continue;
    const issue = row.get("issue") ?? null;
    if (pyTruthy(issue) && typeof issue !== "string") refuseLedger("recorded issue must be text");
    const when = timeOf(row.get("ts"));
    const holds = pyTruthy(issue)
      ? !closed.has(issue as string)
      : when !== undefined && now - 24 * HOUR < when.ms && when.ms <= now;
    if (holds) for (const line of lineNumbers(row.get("rows"))) lines.add(line);
  }
  return lines;
}

/** `(started + timedelta(hours=gap)).isoformat(timespec="minutes")`, in the start's own offset. */
function until(started: Time, gap: number): string {
  const offset = started.stamp.slice(-6);
  const minutes = Number(offset.slice(1, 3)) * 60 + Number(offset.slice(4));
  const shift = (offset.startsWith("-") ? -minutes : minutes) * 60_000;
  const at = new Date(started.ms + gap * HOUR + shift);
  if (!(at.getUTCFullYear() <= 9999)) refuseLedger("retro minimum gap exceeds the calendar range");
  return at.toISOString().slice(0, 16) + offset;
}

/** `_live_retro_start`: when the open retro started, while it still counts as running. */
export function liveStart(state: State, now: number): Time | undefined {
  const live = state.marker && timeOf(state.marker.ts);
  return live && now - live.ms < START_TIMEOUT ? live : undefined;
}

type Due = { rows: Friction[]; urgent: number };

/** `candidate_rows` and `_retro_due`: the rows no live filing holds, when they make a retro due. */
export function dueRows(
  state: State,
  now: number,
  config: Config,
  closed: ReadonlySet<string>,
): Due | undefined {
  const taken = occupied(state.filings, closed, now);
  const rows = state.rows.filter((row) => !taken.has(row.line));
  const urgent = rows.filter(
    ({ severity }) => typeof severity === "string" && config.urgent.includes(severity),
  ).length;
  return rows.length < MIN_ROWS && urgent === 0 ? undefined : { rows, urgent };
}

/** `_retro_gap_due`: the start of the minimum gap that still holds the due rows back. */
export function gapStart(state: State, due: Due, now: number, gap: number): Time | undefined {
  const { marker } = state;
  const last = marker?.ts !== undefined && pyTruthy(marker.ts) ? marker.ts : state.since;
  const started = timeOf(last);
  return gap > 0 && started && now - started.ms < gap * HOUR && due.urgent === 0
    ? started
    : undefined;
}

/** What `--phase start` prints instead of opening a retro, or `undefined` when it opens one. */
export function held(
  state: State,
  now: number,
  due: { config: Config; closed: ReadonlySet<string> } | undefined,
  repo: string,
): string | undefined {
  const live = liveStart(state, now);
  if (live) return `action: retro already running (started ${live.stamp})`;
  if (due === undefined) return undefined;
  const rows = dueRows(state, now, due.config, due.closed);
  if (rows === undefined) return `ok: no retro remains due for ${repo}`;
  const started = gapStart(state, rows, now, due.config.gap);
  if (started) return `action: hold retro until ${until(started, due.config.gap)} (minimum gap)`;
  return undefined;
}
