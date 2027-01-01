import { isRequeued, parsePulls } from "./check.ts";
import type { Reply } from "./github.ts";
import type { decideNotice } from "./notice-decision.ts";
import type { Notice } from "./store.ts";

type Input = Parameters<typeof decideNotice>[0];

export function forgeState(reply: Reply | undefined, notice: Notice): Input["forge"] {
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

export function deliveryForge(forge: Input["forge"], notice: Notice): Input["forge"] {
  // A failed rearm or an unavailable forge read leaves the dequeue eligible for delivery.
  if (forge === "requeued" || (forge === "unknown" && notice.outcome === "dequeued"))
    return "current";
  return forge;
}
