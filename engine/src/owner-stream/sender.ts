import { pythonRegex } from "../parity/regex.ts";

export type Sender =
  | "owner"
  | "unverified_owner"
  | "peer_agent"
  | "scheduled"
  | "harness_system"
  | "unknown";
export type RecordValue = Record<string, unknown>;
export type StreamItem = {
  sender: Sender | "assistant";
  text: string;
  session?: string;
  timestamp: unknown;
  quote?: string | undefined;
  inputIntent?: string | undefined;
};

export function recordValue(value: unknown): RecordValue | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as RecordValue)
    : undefined;
}

export function contentText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((value: unknown) => {
      const block = recordValue(value);
      if (typeof block?.text === "string") return block.text;
      return block?.type === "image" || block?.type === "input_image" ? "[image-only]" : "";
    })
    .filter(Boolean)
    .join("\n");
}

const reminders = pythonRegex("^(?:\\s*<system-reminder>.*?</system-reminder>)+", "is");
const peerWrapper = pythonRegex(
  '^(?:<teammate-message\\b|<cross-session-message\\b|Delegated task ")',
  "i",
);
const systemWrapper = pythonRegex(
  "^(?:<(?:(?:system-reminder|task-notification)\\b|local-command-)|\\[T3 Code:)",
  "i",
);
const wrapper = pythonRegex("^[<\\[]");
const quoteHeader = pythonRegex("^\\[(?:Response:|assistant-quote-)", "i");

function candidate(record: RecordValue, content: unknown, timestamp: unknown): StreamItem {
  const text = contentText(content).replace(reminders, "").trimStart();
  let sender: Sender = "unknown";
  if (
    record.isSidechain === true ||
    (record.senderThreadId ?? null) !== null ||
    record.createdBy === "agent" ||
    peerWrapper.test(text)
  )
    sender = "peer_agent";
  else if (
    (record.origin ?? null) !== null ||
    record.isMeta === true ||
    record.isCompactSummary === true ||
    systemWrapper.test(text) ||
    (Array.isArray(content) &&
      content.length > 0 &&
      content.every((block: unknown) => recordValue(block)?.type === "tool_result"))
  )
    sender = "harness_system";
  else if (
    text &&
    (quoteHeader.test(text) ||
      (Array.isArray(content) && text.startsWith("[image-only]")) ||
      !wrapper.test(text))
  )
    sender = "unverified_owner";
  return { sender, text, timestamp };
}

function claude(record: RecordValue): StreamItem | undefined {
  const attachment = recordValue(record.attachment);
  if (
    record.type === "attachment" &&
    attachment?.type === "queued_command" &&
    attachment.commandMode === "prompt"
  )
    return candidate(
      { ...record, origin: record.origin ?? attachment.origin },
      attachment.prompt,
      record.timestamp,
    );
  const message = recordValue(record.message);
  if ((record.type === "user" || record.type === undefined) && message?.role === "user")
    return candidate(record, message.content, record.timestamp);
  if (
    (record.type !== "assistant" && record.type !== undefined) ||
    message?.role !== "assistant" ||
    record.isSidechain === true
  )
    return undefined;
  const content = message.content;
  const questions = Array.isArray(content)
    ? content.flatMap((value: unknown) => {
        const block = recordValue(value);
        return block?.type === "tool_use" &&
          ["ask_question", "askuserquestion"].includes(String(block.name).toLowerCase())
          ? [JSON.stringify(block.input ?? "")]
          : [];
      })
    : [];
  return {
    sender: "assistant",
    timestamp: record.timestamp,
    text: [contentText(content), ...questions].filter(Boolean).join("\n"),
  };
}

function codex(record: RecordValue): StreamItem | undefined {
  const message = recordValue(record.payload);
  if (record.type !== "response_item" || message?.type !== "message") return undefined;
  if (message.role === "user") return candidate(record, message.content, record.timestamp);
  if (message.role === "assistant")
    return { sender: "assistant", timestamp: record.timestamp, text: contentText(message.content) };
  return message.role === "developer"
    ? { sender: "harness_system", timestamp: record.timestamp, text: "" }
    : undefined;
}

function antigravity(record: RecordValue): StreamItem | undefined {
  if (record.type === "USER_INPUT" && record.source === "USER_EXPLICIT")
    return candidate(record, record.content, record.created_at);
  if (record.type === "PLANNER_RESPONSE")
    return { sender: "assistant", timestamp: record.created_at, text: contentText(record.content) };
  return undefined;
}

export function rawItem(record: RecordValue, antigravitySource: boolean): StreamItem | undefined {
  const item = antigravitySource
    ? antigravity(record)
    : record.type === "response_item"
      ? codex(record)
      : claude(record);
  return item && typeof record.sessionId === "string"
    ? { ...item, session: record.sessionId }
    : item;
}

export function classifySender(record: RecordValue): Sender {
  const sender = rawItem(record, false)?.sender;
  return sender === undefined || sender === "assistant" ? "unknown" : sender;
}

export function quoteSnippet(text: string): string | undefined {
  const response = pythonRegex("^\\[Response:\\s*(.*?)(?:;\\s*ref=[^\\]]*)?\\]", "i").exec(
    text.trimStart(),
  );
  if (response) return response[1]?.trim() ?? "";
  const quote = pythonRegex(
    "^\\[assistant-quote-[^\\]]*\\][^\\n]*\\n((?:\\s*>[^\\n]*(?:\\n|$))+)",
    "i",
  ).exec(text.trimStart());
  if (quote) return quote[1]?.replaceAll(pythonRegex("^\\s*>\\s?", "gm"), "").trim() ?? "";
  return text.trimStart().toLowerCase().startsWith("[assistant-quote-")
    ? text.trimStart().split("\n")[0]
    : undefined;
}
