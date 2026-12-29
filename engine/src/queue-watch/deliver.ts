import { Buffer } from "node:buffer";

import { pullDetailPath, requestState } from "./check.ts";
import { deliveryForge, forgeState } from "./deliver-forge.ts";
import { batchMessage, factOf, messageOf, PAYLOAD_BYTES } from "./deliver-message.ts";
import type { Transport } from "./github.ts";
import { decideNotice } from "./notice-decision.ts";
import { persistIntents } from "./send-intent.ts";
import {
  dropNotice,
  markDelivered,
  readRecord,
  readRecords,
  restoreRequeuedWatch,
  setNoticeHold,
  type Notice,
} from "./store.ts";

type Input = Parameters<typeof decideNotice>[0];
type Safety = Pick<Input, "target" | "listener"> & Partial<Pick<Input, "proof">>;
type ReadSafety = (thread: string) => Safety | null;
type Send = (thread: string, text: string) => Promise<boolean>;
type Result = { error: string; pauseMs: number };
type Entry = { path: string; notice: Notice };
type Prepared = Entry & { start: Input; section: string; bytes: number };
type Checked = Prepared & { forge: Input["forge"]; observedAt: number; possibleRepeat?: boolean };
type Decision = ReturnType<typeof decideNotice>;

const FORGE_FRESH_MS = 1000;
const STATE_ERROR =
  "queue notice state unavailable; action: check queue-watch status and state permissions";
const SEND_ERROR =
  "queue notice delivery unconfirmed; action: check the thread and queue-watch status";
const SIZE_ERROR =
  "queue notice exceeds the delivery size limit; action: check queue-watch state and thread identity";
const UNREADABLE: Safety = { target: "snapshot-unreadable", listener: "unknown" };

function observeSafety(readSafety: ReadSafety, thread: string): Safety {
  try {
    return readSafety(thread) ?? UNREADABLE;
  } catch {
    return UNREADABLE;
  }
}

function fresh(time: number, observedAt: number): boolean {
  const age = time - observedAt;
  return age >= 0 && age < FORGE_FRESH_MS;
}

function planBatch(current: Checked[], safety: Safety, time: number) {
  const deferred: { notice: Notice; decision: Decision }[] = [];
  const sending: Checked[] = [];
  const expired: string[] = [];
  for (const entry of current) {
    const { notice, start, forge, observedAt } = entry;
    const decision = decideNotice({
      ...start,
      ...safety,
      forge: deliveryForge(forge, notice),
      now: time,
      proof: safety.proof ?? null,
    });
    if (!fresh(time, observedAt)) {
      if (decision.action === "send") expired.push(notice.id);
      continue;
    }
    if (decision.action !== "send") {
      deferred.push({ notice, decision });
      continue;
    }
    sending.push(entry);
  }

  return { sending, deferred, expired };
}

function restored(dir: string, notice: Notice, time: number): boolean {
  try {
    return restoreRequeuedWatch(dir, notice, time);
  } catch {
    return false;
  }
}

/** Runs one delivery pass at a time for the service that owns this evaluator. */
export function createDelivery(
  dir: string,
  github: Transport,
  now: () => number,
  readSafety: ReadSafety,
  send: Send,
  reader = requestState(github, now),
  signal?: AbortSignal,
) {
  let active: Promise<Result> | undefined;
  const stopped = (): boolean => signal?.aborted === true;
  const accepted = new Map<string, Notice>();
  const refreshFirst = new Set<string>();
  const failures = new Map<string, { delay: number; until: number; error: string }>();

  const recordAcceptance = (notice: Notice, time: number): void => {
    markDelivered(dir, notice, time);
    accepted.delete(notice.id);
  };

  const readForge = async (notice: Notice): Promise<Input["forge"]> => {
    try {
      const reply = await reader.request(pullDetailPath(notice.repo, notice.pr), "", signal);
      return forgeState(reply, notice);
    } catch {
      return "unknown";
    }
  };

  const backOff = (notice: Notice, error: string): void => {
    const delay = Math.min((failures.get(notice.id)?.delay ?? 15_000) * 2, 300_000);
    failures.set(notice.id, { delay, until: now() + delay, error });
  };

  const prepare = ({ path, notice }: Entry, remaining: number): Prepared | string => {
    const detectedAt = Date.parse(notice.detectedAt);
    const fact = factOf(notice);
    const start: Input = {
      enabled: true,
      detectedAt,
      fact,
      now: now(),
      forge: "unknown",
      target: "snapshot-unreadable",
      listener: "unknown",
      proof: null,
    };
    const early = decideNotice(start);
    if (early.action === "hold" && early.reason !== "forge") {
      setNoticeHold(dir, notice, early, start.now);
      return "";
    }

    const precheck = observeSafety(readSafety, notice.thread);
    const local = decideNotice({ ...start, ...precheck, forge: "current", proof: null });
    if (local.action === "hold") {
      setNoticeHold(dir, notice, local, start.now);
      return "";
    }
    if (local.action === "drop") {
      dropNotice(dir, notice, start.now);
      return "";
    }
    const retry = failures.get(notice.id);
    if (retry !== undefined && retry.until > now()) return retry.error;

    if (fact === null) return "";
    const section = "\n\n" + messageOf(fact, notice.inspect);
    const bytes = Buffer.byteLength(section);
    if (bytes > remaining) {
      // The local hold cleared. Keep any forge hold until a fresh read can resolve it.
      if (notice.held !== undefined && notice.held.reason !== "forge")
        setNoticeHold(dir, notice, local, start.now);
      return bytes > PAYLOAD_BYTES ? SIZE_ERROR : "";
    }
    return { path, notice, start, section, bytes };
  };

  const settle = (notice: Notice, decision: Decision, time: number): void => {
    switch (decision.action) {
      case "hold":
        if (decision.reason === "forge") backOff(notice, "");
        else failures.delete(notice.id);
        setNoticeHold(dir, notice, decision, time);
        break;
      case "drop":
        dropNotice(dir, notice, time);
        break;
      case "suppress":
        markDelivered(dir, notice, time);
        break;
      case "send":
        backOff(notice, SEND_ERROR);
        setNoticeHold(dir, notice, decision, time);
        break;
    }
  };

  const sendBatch = async (
    thread: string,
    text: string,
    notices: Notice[],
    time: number,
  ): Promise<string> => {
    let error = "";
    let sent = false;
    try {
      sent = await send(thread, text);
    } catch {
      // The transport did not confirm delivery.
    }
    if (!sent) error = SEND_ERROR;
    // Remember every ID before attempting any writes. A failed mark must not replay the batch.
    if (sent) {
      for (const notice of notices) {
        failures.delete(notice.id);
        accepted.set(notice.id, notice);
      }
    }
    for (const notice of notices) {
      try {
        if (sent) recordAcceptance(notice, time);
        else settle(notice, { action: "send", reason: "unconfirmed" }, time);
      } catch {
        error = STATE_ERROR;
      }
    }
    return error;
  };

  const checkThread = async (entries: Entry[]) => {
    let error = "";
    let remaining = PAYLOAD_BYTES;
    const checked: Checked[] = [];
    const skipped: Entry[] = [];
    const ordered = entries.toSorted(
      (a, b) => Number(refreshFirst.has(b.notice.id)) - Number(refreshFirst.has(a.notice.id)),
    );
    for (const entry of ordered) {
      if (stopped()) break;
      const first = checked[0];
      if (first !== undefined && now() - first.observedAt >= FORGE_FRESH_MS) remaining = 0;
      if (remaining === 0) {
        skipped.push(entry);
        continue;
      }
      try {
        const prepared = prepare(entry, remaining);
        if (typeof prepared === "string") {
          if (prepared !== "") error = prepared;
          continue;
        }
        const refreshing = refreshFirst.delete(prepared.notice.id);
        const forge = await readForge(prepared.notice);
        // Give a previously expired notice a chance to send before another slow forge read.
        const result = deliveryForge(forge, prepared.notice);
        if (result !== "unknown" && result !== "merged")
          remaining = refreshing ? 0 : remaining - prepared.bytes;
        checked.push({ ...prepared, forge, observedAt: now() });
      } catch {
        error = STATE_ERROR;
      }
    }
    return { checked, skipped, error };
  };

  const restoreWatches = (current: Checked[], thread: string): Checked[] => {
    if (!current.some(({ forge }) => forge === "requeued")) return current;
    if (observeSafety(readSafety, thread).target === "gone") return current;
    return current.filter(({ forge, notice, observedAt }) => {
      const time = now();
      return forge !== "requeued" || !fresh(time, observedAt) || !restored(dir, notice, time);
    });
  };

  const readPending = (entries: Checked[]) => {
    let error = "";
    const current: Checked[] = [];
    for (const entry of entries) {
      try {
        const notice = readRecord(entry.path)?.pending.find(({ id }) => id === entry.notice.id);
        if (notice !== undefined)
          current.push({
            ...entry,
            notice,
            possibleRepeat: entry.possibleRepeat ?? notice.sendIntent === true,
          });
      } catch {
        error = STATE_ERROR;
      }
    }
    return { current, error };
  };

  const finishThread = async (thread: string, checked: Checked[]): Promise<string> => {
    const first = readPending(checked);
    let error = first.error;
    if (first.current.length === 0 || stopped()) return error;

    const ready = restoreWatches(first.current, thread);
    // Read question safety after every forge and pending-record read for this thread.
    const safety = observeSafety(readSafety, thread);
    const time = now();
    const batch = planBatch(ready, safety, time);
    for (const id of batch.expired) refreshFirst.add(id);
    const pending = persistIntents(dir, batch.sending, time);
    if (pending.error !== "") error = pending.error;
    const verified = readPending(pending.ready);
    if (verified.error !== "") error = verified.error;
    const final = planBatch(
      verified.current,
      verified.current.length > 0 ? observeSafety(readSafety, thread) : safety,
      now(),
    );
    for (const id of final.expired) refreshFirst.add(id);
    if (final.sending.length > 0 && !stopped()) {
      const problem = await sendBatch(
        thread,
        batchMessage(
          final.sending.map(({ section }) => section),
          final.sending.some(({ possibleRepeat }) => possibleRepeat === true),
        ),
        final.sending.map(({ notice }) => notice),
        time,
      );
      if (problem !== "") error = problem;
    }
    for (const { notice, decision } of [...batch.deferred, ...final.deferred]) {
      try {
        settle(notice, decision, time);
      } catch {
        error = STATE_ERROR;
      }
    }
    return error;
  };

  const deliverThread = async (thread: string, entries: Entry[]): Promise<string> => {
    const { checked, skipped, error: checkError } = await checkThread(entries);
    let error = (await finishThread(thread, checked)) || checkError;
    // Reconcile local holds without putting their I/O between the final forge read and send.
    for (const entry of skipped) {
      if (stopped()) break;
      try {
        const problem = prepare(entry, 0);
        if (typeof problem === "string" && problem !== "") error = problem;
      } catch {
        error = STATE_ERROR;
      }
    }
    return error;
  };

  const pass = async (): Promise<Result> => {
    let error = "";
    // Retain an accepted ID across failed writes, even if its record cannot currently be read.
    for (const notice of accepted.values()) {
      try {
        recordAcceptance(notice, now());
      } catch {
        error = STATE_ERROR;
      }
    }
    try {
      const records = readRecords(dir);
      const pending = new Set(
        records.flatMap(({ record }) => record?.pending.map(({ id }) => id) ?? []),
      );
      for (const id of failures.keys()) if (!pending.has(id)) failures.delete(id);
      for (const id of refreshFirst) if (!pending.has(id)) refreshFirst.delete(id);
      const threads = new Map<string, Entry[]>();
      for (const { path, record } of records) {
        if (record === undefined) {
          error = STATE_ERROR;
          continue;
        }
        for (const notice of record.pending) {
          if (accepted.has(notice.id)) continue;
          const entries = threads.get(notice.thread);
          if (entries === undefined) threads.set(notice.thread, [{ path, notice }]);
          else entries.push({ path, notice });
        }
      }
      for (const [thread, entries] of Array.from(threads)) {
        if (stopped()) break;
        const problem = await deliverThread(thread, entries).catch(() => STATE_ERROR);
        if (problem !== "") error = problem;
      }
    } catch {
      error = STATE_ERROR;
    }
    return { error, pauseMs: reader.pause() };
  };
  return (): Promise<Result> => {
    active ??= Promise.resolve()
      .then(pass)
      .finally(() => {
        active = undefined;
      });
    return active;
  };
}
