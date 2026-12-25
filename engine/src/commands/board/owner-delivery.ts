// `_deliver_owner_questions` for `board --mine`.
import { createHash } from "node:crypto";
import { join } from "node:path";

import { pythonRegex } from "../../parity/regex.ts";
import { forgeMatches } from "../../plan-catalog/pauses.ts";
import { parseInstant, pyDumps } from "../../supervision/text.ts";
import type { SelectionResult } from "../selection/types.ts";
import type { Row } from "./board-plans.ts";
import { isMap, own, type Json } from "./listing.ts";
import * as lock from "./owner-lock.ts";
import { parseJson, readState } from "./read.ts";

export { skillVersionNotes, type OwnerOpts } from "./skill-version.ts";

const DAY = pythonRegex(String.raw`^[0-9]{4}-[0-9]{2}-[0-9]{2}\Z`);
const SHA256 = pythonRegex(String.raw`^[0-9a-f]{64}\Z`);
type OwnerLine = { slug: string; row: Row; held: boolean };

const stamped = (v: unknown): number | undefined => {
  if (typeof v !== "string" || v.slice(0, -1).includes("Z")) return undefined;
  const at = parseInstant(v);
  return at?.offset === true ? at.micros / 1e6 : undefined;
};

export const hasQualifiedRef = (rows: readonly Row[]): boolean =>
  rows.some(
    (r) =>
      r.group !== "done" &&
      forgeMatches(r.ref).hits.some(
        ({ m }) =>
          (m[1] !== undefined && !m[0].toLowerCase().includes("/pull/")) || m[2] !== undefined,
      ),
  );

function checkState(loaded: unknown, mine: string, path: string) {
  const err = (msg: string) => ({ exit: lock.failResult(`${msg} in ${path}`).result });
  const days = isMap(loaded) ? own(loaded, "days") : undefined;
  if (!isMap(days) || Object.values(days).some((d) => typeof d !== "string" || !DAY.test(d)))
    return err(`repair invalid days value ${lock.pyRepr(days ?? null)}`);
  const dels = own(loaded as Json, "owner_questions") ?? {};
  if (!isMap(dels)) return err(`repair invalid owner_questions value ${lock.pyRepr(dels)}`);
  const prev = own(dels, mine) ?? {};
  if (!isMap(prev))
    return err(
      `repair invalid owner_questions entry ${lock.pyRepr(prev)} for ${lock.pyRepr(mine)}`,
    );
  return { prev };
}

const questionFp = (row: Row): string => {
  const q: unknown[] = [row.decision, row.state];
  if (row.asked !== "" || row.decisions !== "")
    q.push(row.askedCol ? row.asked : null, row.decisionsCol ? row.decisions : null);
  return createHash("sha256").update(pyDumps(q), "utf8").digest("hex");
};

export function prepareDelivery(
  pdir: string,
  pending: readonly OwnerLine[],
  nowSec: number,
  nowIso: string,
  opts: { mine: string; reminderHours: number },
  limit: number | undefined,
):
  | {
      kind: "ok";
      due: number;
      unchanged: number;
      dueRows: ReadonlySet<Row>;
      reportedRows: ReadonlySet<Row>;
      commit: () => string | undefined;
    }
  | { kind: "exit"; result: SelectionResult } {
  const flock = lock.findFlock();
  const path = join(pdir, ".board-nudges.json");
  lock.checkLockFile(path + ".lock");
  const raw = readState(path, '{"days": {}}');
  const loaded = parseJson(raw.text);
  const checked = checkState(loaded, opts.mine, path);
  const refuse = (result: SelectionResult) => (
    lock.touchLock(flock, path + ".lock"),
    { kind: "exit" as const, result }
  );
  if ("exit" in checked) return refuse(checked.exit);
  const previous = checked.prev;
  const current: Json = {};
  const dueList: [string, string][] = [];
  const dueRows = new Set<Row>();
  const reportedRows = new Set<Row>();
  let unchanged = 0;
  for (const { slug, row, held } of pending) {
    const key = pyDumps([slug, row.id]);
    if (held) {
      if (Object.hasOwn(previous, key)) current[key] = previous[key];
      continue;
    }
    const fp = questionFp(row);
    const hasPrev = Object.hasOwn(previous, key);
    const entry = hasPrev ? previous[key] : undefined;
    const ts = isMap(entry) ? stamped(own(entry, "ts")) : undefined;
    const pfp = isMap(entry) ? own(entry, "fingerprint") : undefined;
    if (hasPrev && (ts === undefined || !SHA256.test(String(pfp)))) {
      const msg = `repair invalid delivery value ${lock.pyRepr(entry)} for ${key} in ${path}`;
      return refuse(lock.failResult(msg).result);
    }
    const age = ts === undefined ? -1 : (nowSec - ts) / 3600;
    if (ts !== undefined && pfp === fp && age >= 0 && age < opts.reminderHours) {
      reportedRows.add(row);
      unchanged++;
      current[key] = entry;
    } else {
      dueRows.add(row);
      dueList.push([key, fp]);
      if (hasPrev) current[key] = entry;
    }
  }
  for (const [k, fp] of limit === undefined ? dueList : dueList.slice(0, limit))
    current[k] = { fingerprint: fp, ts: nowIso };
  const changed = lock.pyJson(current, true) !== lock.pyJson(previous, true);
  const build = (cur: Json) => {
    const held = own(cur, "owner_questions");
    const nextDel: Json = isMap(held) ? { ...held } : {};
    if (Object.keys(current).length > 0) nextDel[opts.mine] = current;
    else delete nextDel[opts.mine];
    return lock.pyJson({ ...cur, owner_questions: nextDel }) + "\n";
  };
  if (changed) build(loaded as Json);
  const err = "Permission denied or write failed";
  const commit = () => (
    lock.touchLock(flock, path + ".lock"),
    changed ? lock.casCommit(flock, path, '{"days": {}}', raw, loaded, build, err) : undefined
  );
  return { kind: "ok", due: dueList.length, unchanged, dueRows, reportedRows, commit };
}
