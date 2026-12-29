// `_deliver_owner_questions` for `board --mine`.
import { createHash } from "node:crypto";
import { dirname, join } from "node:path";

import { pythonRegex } from "../../parity/regex.ts";
import { parseInstant, pyDumps } from "../../supervision/text.ts";
import type { SelectionResult } from "../selection/types.ts";
import type { Row } from "./board-plans.ts";
import { isMap, own, type Json } from "./listing.ts";
import * as lock from "./owner-lock.ts";
import { parseJson, readState } from "./read.ts";
import { skillVersionNotes } from "./skill-version.ts";

export { skillVersionNotes, type OwnerOpts } from "./skill-version.ts";

const DAY = pythonRegex(String.raw`^[0-9]{4}-[0-9]{2}-[0-9]{2}\Z`);
const SHA256 = pythonRegex(String.raw`^[0-9a-f]{64}\Z`);
const NUDGES = ".board-nudges.json";
type OwnerLine = { slug: string; row: Row; held: boolean };
type DelOk = {
  kind: "ok";
  due: number;
  unchanged: number;
  dueRows: Set<Row>;
  reportedRows: Set<Row>;
  error: string | undefined;
};
type DelOut = DelOk | { kind: "exit"; result: SelectionResult };

const stamped = (v: unknown): number | undefined => {
  if (typeof v !== "string" || v.slice(0, -1).includes("Z")) return undefined;
  const at = parseInstant(v);
  return at?.offset === true ? at.micros / 1e6 : undefined;
};

function checkState(loaded: unknown, mine: string, path: string) {
  const [r, err] = [lock.pyRepr, (msg: string) => lock.failResult(`${msg} in ${path}`)];
  const days = isMap(loaded) ? own(loaded, "days") : undefined;
  if (!isMap(days) || Object.values(days).some((d) => typeof d !== "string" || !DAY.test(d)))
    return err(`repair invalid days value ${r(days ?? null)}`);
  const dels = own(loaded as Json, "owner_questions") ?? {};
  if (!isMap(dels)) return err(`repair invalid owner_questions value ${r(dels)}`);
  const prev = own(dels, mine) ?? {};
  if (!isMap(prev)) return err(`repair invalid owner_questions entry ${r(prev)} for ${r(mine)}`);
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
  | { kind: "ok"; change: lock.Change; done: (error: string | undefined) => DelOut }
  | { kind: "exit"; result: SelectionResult } {
  const path = join(pdir, NUDGES);
  lock.checkLockFile(path + ".lock");
  const raw = readState(path, '{"days": {}}');
  const loaded = parseJson(raw.text);
  let body: string | undefined;
  const compute = (cur: unknown): DelOut => {
    body = undefined;
    const checked = checkState(cur, opts.mine, path);
    if ("kind" in checked) return checked;
    const [previous, current] = [checked.prev, {} as Json];
    const dueList: [string, string][] = [];
    const [dueRows, reportedRows] = [new Set<Row>(), new Set<Row>()];
    let unchanged = 0;
    for (const { slug, row, held } of pending) {
      const key = pyDumps([slug, row.id]);
      if (held) {
        if (Object.hasOwn(previous, key)) current[key] = previous[key];
        continue;
      }
      const fp = questionFp(row);
      const [hasPrev, entry] = [Object.hasOwn(previous, key), own(previous, key)];
      const [ts, pfp] = isMap(entry) ? [stamped(own(entry, "ts")), own(entry, "fingerprint")] : [];
      if (hasPrev && (ts === undefined || !SHA256.test(String(pfp))))
        return lock.failResult(
          `repair invalid delivery value ${lock.pyRepr(entry)} for ${key} in ${path}`,
        );
      if (hasPrev) current[key] = entry;
      const age = ts === undefined ? -1 : (nowSec - ts) / 3600;
      if (ts !== undefined && pfp === fp && age >= 0 && age < opts.reminderHours) {
        reportedRows.add(row);
        unchanged++;
      } else {
        dueRows.add(row);
        dueList.push([key, fp]);
      }
    }
    for (const [k, fp] of limit === undefined ? dueList : dueList.slice(0, limit))
      current[k] = { fingerprint: fp, ts: nowIso };
    if (lock.pyJson(current, true) !== lock.pyJson(previous, true)) {
      const held = own(cur as Json, "owner_questions");
      const nextDel: Json = isMap(held) ? { ...held } : {};
      if (Object.keys(current).length > 0) nextDel[opts.mine] = current;
      else delete nextDel[opts.mine];
      body = lock.pyJson({ ...(cur as Json), owner_questions: nextDel }) + "\n";
    }
    return { kind: "ok", due: dueList.length, unchanged, dueRows, reportedRows, error: undefined };
  };
  const first = compute(loaded);
  if (first.kind === "exit") return first;
  const err = "Permission denied or write failed";
  let [fresh, last]: [DelOut, DelOk] = [first, first];
  const build = (cur: Json) => (
    (fresh = compute(cur)),
    fresh.kind === "ok" ? ((last = fresh), body) : undefined
  );
  const done = (error: string | undefined) =>
    error === undefined ? fresh : ((last.error = error), last);
  const change = { path, missing: '{"days": {}}', raw, loaded, build, errMsg: err };
  return { kind: "ok", change, done };
}

type Version = Extract<ReturnType<typeof skillVersionNotes>, { kind: "ok" }>;

/**
 * Write the version acknowledgement and the delivery record in one commit, so a deferral leaves
 * neither. Without a delivery the version is written alone, as Python does before it fails.
 */
export function commitOwner(
  ver: Version,
  del: ReturnType<typeof prepareDelivery>,
): { version: ReturnType<Version["done"]>; delivery: DelOut } {
  const changes = del.kind === "ok" ? [ver.change, del.change] : [ver.change];
  const flock = lock.findFlock();
  const failed = lock.casCommitAll(flock, changes);
  const version = ver.done(failed?.at === 0 ? failed.message : undefined);
  // Python creates the delivery lock before it rejects the state. Here it waits for the commit,
  // which may defer.
  if (del.kind === "exit" && version.kind !== "exit")
    lock.touchLock(flock, join(dirname(ver.change.path), NUDGES + ".lock"));
  const delivery =
    del.kind === "ok" ? del.done(failed?.at === 1 ? failed.message : undefined) : del;
  return { version, delivery };
}
