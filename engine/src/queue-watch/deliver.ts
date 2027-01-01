import { isRequeued, parsePulls, pullDetailPath, requestState } from "./check.ts";
import type { Reply, Transport } from "./github.ts";
import { decideNotice } from "./notice-decision.ts";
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
type Fact = NonNullable<Input["fact"]>;
type Safety = Pick<Input, "target" | "listener"> & Partial<Pick<Input, "proof">>;
type ReadSafety = (thread: string) => Safety | null;
type Send = (thread: string, text: string) => Promise<boolean>;
type Result = { error: string; pauseMs: number };

const HOST = "github.com"; // ghTransport pins this host and removes GH_HOST.
const STATE_ERROR =
  "queue notice state unavailable; action: check queue-watch status and state permissions";
const SEND_ERROR =
  "queue notice delivery unconfirmed; action: check the thread and queue-watch status";
const UNREADABLE: Safety = { target: "snapshot-unreadable", listener: "unknown" };

function factOf(notice: Notice): Fact | null {
  const { thread, repo, pr, head, id: visit, outcome } = notice;
  switch (outcome) {
    case "dequeued":
    case "closed":
    case "head-changed":
    case "unavailable":
      return { thread, host: HOST, repo: repo.toLowerCase(), pr, head, visit, outcome };
    default:
      return null;
  }
}

function messageOf(
  { thread, host, repo, pr, head, visit, outcome }: Fact,
  inspect: string,
): string {
  return [
    "Automatic tool notice. This answers no question.",
    `Queue-watch outcome: ${outcome} for https://${host}/${repo}/pull/${pr}.`,
    "Before acting, confirm that the watched head is still current.",
    `Fact key: ${JSON.stringify([thread, host, repo, pr, head, visit, outcome])}`,
    inspect === ""
      ? "Inspect the pull request at the URL above."
      : `Watch inspect command: ${inspect}`,
  ].join("\n");
}

function forgeState(reply: Reply | undefined, notice: Notice): Input["forge"] {
  if (reply?.status === 404 && notice.outcome === "unavailable") return "current";
  if (reply?.status !== 200) return "unknown";
  try {
    const pull = parsePulls(reply.body, notice.pr)[0];
    if (pull?.merged === true || typeof pull?.merged_at === "string") return "merged";
    if (pull === undefined || (pull.merged !== false && pull.merged_at !== null)) return "unknown";
    if (pull.state === "open" && notice.outcome === "closed") return "reopened";
    if (notice.head !== null && pull.head.sha !== notice.head) return "head-changed";
    if (isRequeued(pull, notice)) return "requeued";
    return "current";
  } catch {
    return "unknown";
  }
}

function observeSafety(readSafety: ReadSafety, thread: string): Safety {
  try {
    return readSafety(thread) ?? UNREADABLE;
  } catch {
    return UNREADABLE;
  }
}

function restored(dir: string, notice: Notice, time: number): boolean {
  try {
    return restoreRequeuedWatch(dir, notice, time);
  } catch {
    return false;
  }
}

function deliveryForge(forge: Input["forge"], notice: Notice): Input["forge"] {
  // A failed rearm or an unavailable forge read leaves the dequeue eligible for delivery.
  if (forge === "requeued" || (forge === "unknown" && notice.outcome === "dequeued"))
    return "current";
  return forge;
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
  const accepted = new Map<string, Notice>();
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

  const evaluate = async (path: string, notice: Notice): Promise<string> => {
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

    const forge = await readForge(notice);
    const pending = readRecord(path)?.pending.find(({ id }) => id === notice.id);
    if (pending === undefined || signal?.aborted === true) return "";

    const time = now();
    const text = fact === null ? "" : messageOf(fact, pending.inspect);
    const safety = observeSafety(readSafety, pending.thread);
    if (forge === "requeued" && safety.target !== "gone" && restored(dir, pending, time)) return "";
    const decision = decideNotice({
      ...start,
      ...safety,
      forge: deliveryForge(forge, pending),
      now: time,
      proof: safety.proof ?? null,
    });
    switch (decision.action) {
      case "hold":
        if (decision.reason === "forge") backOff(pending, "");
        else failures.delete(pending.id);
        setNoticeHold(dir, pending, decision, time);
        break;
      case "drop":
        dropNotice(dir, pending, time);
        break;
      case "suppress":
        markDelivered(dir, pending, time);
        break;
      case "send":
        if ((await send(pending.thread, text).catch(() => false)) === true) {
          failures.delete(pending.id);
          accepted.set(pending.id, pending);
          recordAcceptance(pending, time);
        } else {
          backOff(pending, SEND_ERROR);
          setNoticeHold(dir, pending, decision, time);
          return SEND_ERROR;
        }
        break;
    }
    return "";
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
      for (const { path, record } of records) {
        if (record === undefined) {
          error = STATE_ERROR;
          continue;
        }
        for (const notice of record.pending) {
          if (signal?.aborted === true) return { error, pauseMs: reader.pause() };
          if (accepted.has(notice.id)) continue;
          const problem = await evaluate(path, notice).catch(() => STATE_ERROR);
          if (problem !== "") error = problem;
        }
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
