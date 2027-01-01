// What the single snapshot tick (`tick-single.ts`) reads and requires of the host beside its plan.
import { join } from "node:path";

import { preference } from "../../core/assets.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { suspiciousRepo } from "../landing/review-linked-gate.ts";
import { deferNow } from "../selection/types.ts";
import { isMap, own } from "./listing.ts";
import { readJson } from "./read.ts";
import { absent } from "./sandbox.ts";
import type { TickHost } from "./state.ts";

export const PLAIN = pythonRegex(String.raw`^[A-Za-z0-9_./-]+\Z`);
const REF = pythonRegex(String.raw`^[A-Za-z0-9_./#-]+\Z`);
const BOARD_KEYS = ["language", "state_prefixes", "nudge_timezone"];
const OPEN = ["running", "waiting", "idle"];
const ROLES = ["implementer", "reviewer", "orchestrator"];

export type Thread = { id: string; ref: string; state: string; role: string };
export type Snapshot = { repo: string; owner: string | undefined; threads: Thread[] };
function exact(value: unknown, keys: readonly string[], snapshot = false): Record<string, unknown> {
  if (
    !isMap(value) ||
    (snapshot
      ? keys.some((key) => !Object.hasOwn(value, key)) || Object.hasOwn(value, "signals")
      : Object.keys(value).sort().join() !== [...keys].sort().join())
  )
    return deferNow("thread snapshot needs Python");
  return value;
}

function word(value: unknown, pattern: RegExp): string {
  if (typeof value !== "string" || !pattern.test(value))
    return deferNow("thread snapshot needs Python");
  return value;
}

/** Read the snapshot fields used by tick; unknown top-level metadata is ignored. */
export function readThreads(path: string): Snapshot {
  const data = exact(readJson(path), ["repo", "threads"], true);
  const repo = word(own(data, "repo"), PLAIN);
  if (suspiciousRepo(repo)) deferNow("an invalid repo needs Python");
  const rows = own(data, "threads");
  if (!Array.isArray(rows)) return deferNow("thread snapshot needs Python");
  const threads = (rows as unknown[]).map((row) => {
    const map = exact(row, ["id", "ref", "state", "role"]);
    const thread = {
      id: word(own(map, "id"), PLAIN),
      ref: word(own(map, "ref"), REF),
      state: word(own(map, "state"), PLAIN),
      role: word(own(map, "role"), PLAIN),
    };
    if (!OPEN.includes(thread.state) || !ROLES.includes(thread.role))
      deferNow("thread state needs Python");
    return thread;
  });
  const ids = new Set(threads.map((thread) => thread.id));
  if (ids.size !== threads.length) deferNow("thread snapshot needs Python");
  let owner: string | undefined;
  if (Object.hasOwn(data, "owner_thread")) {
    owner = word(own(data, "owner_thread"), PLAIN);
    if (!ids.has(owner)) deferNow("thread snapshot needs Python");
  } else {
    const owners = threads.filter((thread) => thread.role === "orchestrator");
    if (owners.length === 1) owner = owners[0]?.id;
  }
  return { repo, owner, threads };
}

/** Preferences that would change the tick's clock, review rules or board defaults. */
export function requireDefaults(host: TickHost): void {
  const assets = host.assets;
  if (assets !== undefined) {
    if (["tick", "review"].some((key) => preference(assets.raw, key) !== undefined))
      deferNow("tick or review preferences need Python");
    const board = preference(assets.raw, "board");
    if (board !== undefined && board !== null) {
      if (!(board instanceof Map)) deferNow("board preferences need Python");
      else if ([...board.keys()].some((key) => !BOARD_KEYS.includes(String(key))))
        deferNow("board preferences need Python");
    }
  }
  const ledger = join(host.dir, "ledger.jsonl");
  if (absent(ledger)) deferNow("ledger is absent");
}
