import { recordValue } from "./sender.ts";
import type { RecordValue, Sender, StreamItem } from "./sender.ts";

export const t3NonMessages = new Set<unknown>(
  "checkpoint command_execution dynamic_tool file_change notification reasoning subagent".split(
    " ",
  ),
);

export function t3Item(record: RecordValue): StreamItem | undefined {
  const item = {
    timestamp: record.updatedAt,
    text: typeof record.text === "string" ? record.text : "",
  };
  if (record.type === "assistant_message") return { ...item, sender: "assistant" };
  if (record.type === "user_input_request") return t3Answer(record, item);
  if (record.type !== "user_message") return undefined;
  const text =
    item.text ||
    (Array.isArray(record.attachments) && record.attachments.length ? "[image-only]" : "");
  return {
    ...item,
    text,
    sender: text ? t3Sender(record) : "unknown",
    quote:
      typeof record.context === "string"
        ? record.context || undefined
        : JSON.stringify(record.context ?? undefined),
    inputIntent: typeof record.inputIntent === "string" ? record.inputIntent : undefined,
  };
}

function t3Answer(record: RecordValue, item: Pick<StreamItem, "timestamp" | "text">): StreamItem {
  if (record.status === undefined) return { ...item, sender: "unknown" };
  if (record.status !== "completed") return { ...item, sender: "harness_system" };
  const response = recordValue(record.questionAnswer);
  const answers = response?.answers ?? record.answers;
  const text = answers === undefined ? item.text : JSON.stringify(answers);
  const peer = recordValue(record.answeredBy)?.threadId;
  const sender =
    record.answeredBy === null && text !== ""
      ? "owner"
      : typeof peer === "string" && peer !== ""
        ? "peer_agent"
        : "unknown";
  return {
    ...item,
    sender,
    text,
    quote: JSON.stringify(response?.questionTextById ?? record.questions),
  };
}

function t3Sender(record: RecordValue): Sender {
  if ((record.scheduledTaskId ?? null) !== null) return "scheduled";
  if (
    (record.senderThreadId ?? null) !== null ||
    record.createdBy === "agent" ||
    ["mcp", "provider", "server"].includes(String(record.creationSource))
  )
    return "peer_agent";
  if (record.createdBy === "system") return "harness_system";
  if (record.creationSource !== "web" && record.creationSource !== "mobile") return "unknown";
  if (record.createdBy === "user") return "owner";
  return (record.createdBy ?? null) === null ? "unverified_owner" : "unknown";
}
