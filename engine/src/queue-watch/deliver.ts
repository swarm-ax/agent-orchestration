import { parsePulls, pullDetailPath } from "./check.ts";
import type { Reply, Transport } from "./github.ts";
import { decideNotice } from "./notice-decision.ts";
import {
  dropNotice,
  markDelivered,
  readRecord,
  readRecords,
  setNoticeHold,
  type Notice,
  type PullRecord,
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
    return "current";
  } catch {
    return "unknown";
  }
}

function laterVisit(record: PullRecord, index: number, detectedAt: number): boolean {
  // The active watch follows all ended watches. The pending array preserves end order.
  return (
    record.watch !== null ||
    index < record.pending.length - 1 ||
    record.delivered.some(({ notice }) => Date.parse(notice.detectedAt) > detectedAt)
  );
}

function observeSafety(readSafety: ReadSafety, thread: string): Safety {
  try {
    return readSafety(thread) ?? UNREADABLE;
  } catch {
    return UNREADABLE;
  }
}

/** Runs one delivery pass at a time for the service that owns this evaluator. */
export function createDelivery(
  dir: string,
  github: Transport,
  now: () => number,
  readSafety: ReadSafety,
  send: Send,
) {
  let pausedUntil = 0;
  const pause = () => Math.max(0, pausedUntil - now());
  let active: Promise<Result> | undefined;

  const readForge = async (notice: Notice): Promise<Input["forge"]> => {
    if (pause() > 0) return "unknown";
    try {
      const reply = await github.get(pullDetailPath(notice), "");
      if (reply.pauseMs !== undefined) pausedUntil = now() + Math.max(1_000, reply.pauseMs);
      return forgeState(reply, notice);
    } catch {
      return "unknown";
    }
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

    const observed = await readForge(notice);
    const record = readRecord(path);
    const index = record?.pending.findIndex(({ id }) => id === notice.id) ?? -1;
    const pending = record?.pending[index];
    if (record === undefined || pending === undefined) return "";

    const forge =
      observed === "merged" || !laterVisit(record, index, detectedAt) ? observed : "requeued";
    const time = now();
    const text = fact === null ? "" : messageOf(fact, pending.inspect);
    const safety = observeSafety(readSafety, pending.thread);
    const decision = decideNotice({
      ...start,
      ...safety,
      forge,
      now: time,
      proof: safety.proof ?? null,
    });
    switch (decision.action) {
      case "hold":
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
          markDelivered(dir, pending, time);
        } else {
          setNoticeHold(dir, pending, decision, time);
          return SEND_ERROR;
        }
        break;
    }
    return "";
  };

  const pass = async (): Promise<Result> => {
    let error = "";
    try {
      for (const { path, record } of readRecords(dir)) {
        if (record === undefined) {
          error = STATE_ERROR;
          continue;
        }
        for (const notice of record.pending) {
          const problem = await evaluate(path, notice).catch(() => STATE_ERROR);
          if (problem !== "") error = problem;
        }
      }
    } catch {
      error = STATE_ERROR;
    }
    return { error, pauseMs: pause() };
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
