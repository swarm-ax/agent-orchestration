// What the single snapshot tick (`tick-single.ts`) reads and requires of the host beside its plan.
import { lstatSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, join } from "node:path";

import { preference } from "../../core/assets.ts";
import { entriesOf } from "../../host/ledger.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { deferNow } from "../selection/types.ts";
import { isMap, own } from "./listing.ts";
import { readJson } from "./read.ts";
import { absent } from "./sandbox.ts";
import type { TickHost } from "./state.ts";

export const PLAIN = pythonRegex(String.raw`^[A-Za-z0-9_./-]+\Z`);
const SPEAKS_OF_REPORTS = pythonRegex(String.raw`reports\s+to`, "i");
const BOARD_KEYS = ["language", "state_prefixes"];
const OPEN = ["running", "waiting", "idle"];
const ROLES = ["implementer", "reviewer", "orchestrator"];

export type Thread = { id: string; ref: string; state: string; role: string };
export type Snapshot = { owner: string; threads: Thread[] };
function exact(value: unknown, keys: readonly string[]): Record<string, unknown> {
  if (!isMap(value) || Object.keys(value).sort().join() !== [...keys].sort().join())
    return deferNow("thread snapshot needs Python");
  return value;
}

function word(value: unknown): string {
  if (typeof value !== "string" || !PLAIN.test(value))
    return deferNow("thread snapshot needs Python");
  return value;
}

/** Only the keys `repo`, `owner_thread` and `threads` of `id`, `ref`, `state` and `role`. */
export function readThreads(path: string): Snapshot {
  const data = exact(readJson(path), ["repo", "owner_thread", "threads"]);
  word(own(data, "repo"));
  const rows = own(data, "threads");
  if (!Array.isArray(rows)) return deferNow("thread snapshot needs Python");
  const threads = (rows as unknown[]).map((row) => {
    const map = exact(row, ["id", "ref", "state", "role"]);
    const thread = {
      id: word(own(map, "id")),
      ref: word(own(map, "ref")),
      state: word(own(map, "state")),
      role: word(own(map, "role")),
    };
    if (!OPEN.includes(thread.state) || !ROLES.includes(thread.role))
      deferNow("thread state needs Python");
    return thread;
  });
  const owner = word(own(data, "owner_thread"));
  const ids = new Set(threads.map((thread) => thread.id));
  if (ids.size !== threads.length || !ids.has(owner)) deferNow("thread snapshot needs Python");
  return { owner, threads };
}

/** Preferences and ledger history that would change the tick's clock, review advice or plan age. */
export function requireDefaults(host: TickHost): void {
  const assets = host.assets ?? deferNow("snapshot or plan present");
  if (["tick", "review"].some((key) => preference(assets.raw, key) !== undefined))
    deferNow("tick or review preferences need Python");
  const board = preference(assets.raw, "board");
  if (board !== undefined && board !== null) {
    if (!(board instanceof Map)) deferNow("board preferences need Python");
    else if ([...board.keys()].some((key) => !BOARD_KEYS.includes(String(key))))
      deferNow("board preferences need Python");
  }
  const ledger = join(host.dir, "ledger.jsonl");
  if (absent(ledger)) deferNow("ledger is absent");
  let rounds = 0;
  for (const [, row] of entriesOf(host.dir, undefined, true)) {
    if (row["event"] === "review-cap") deferNow("review cap history needs Python");
    if (row["event"] !== "review-round") continue;
    rounds++;
    if (row["result"] !== "clean" || "implementer" in row || "cap_decision" in row || rounds > 1)
      deferNow("review history needs Python");
  }
}

/** `discover_children` finds nothing: no other plan beside this one names who it reports to. */
export function requireNoChildPlans(plan: string): void {
  const dir = dirname(plan);
  for (const name of readdirSync(dir)) {
    if (!name.endsWith(".md") || name.endsWith(".log.md") || name === basename(plan)) continue;
    const path = join(dir, name);
    if (!lstatSync(path).isFile() || statSync(path).size > 1024 * 1024)
      deferNow("child health needs Python");
    if (SPEAKS_OF_REPORTS.test(readFileSync(path, "utf8"))) deferNow("child health needs Python");
  }
}
