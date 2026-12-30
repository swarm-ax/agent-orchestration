import { pythonRegex } from "../parity/regex.ts";
export type Sender = "owner" | "peer_agent" | "scheduled" | "harness_system" | "unknown";
export type RecordValue = Record<string, unknown>;

export function contentText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((block: unknown) =>
      typeof block === "object" &&
      block !== null &&
      "text" in block &&
      typeof block.text === "string"
        ? block.text
        : "",
    )
    .filter(Boolean)
    .join("\n");
}

export function classifySender(record: RecordValue): Sender {
  if (record.isCompactSummary === true || record.isMeta === true) return "harness_system";
  const message = (record.message ?? record) as RecordValue;
  const content = message.content;
  if (
    Array.isArray(content) &&
    content.length > 0 &&
    content.every(
      (b: unknown) =>
        typeof b === "object" && b !== null && "type" in b && b.type === "tool_result",
    )
  )
    return "harness_system";
  const text = contentText(content).trimStart();
  if (
    !text ||
    pythonRegex(
      "^<(?:task-notification|system-reminder|local-command-|command-name|command-message)",
      "i",
    ).test(text)
  )
    return "harness_system";
  if ("senderThreadId" in record || "creationSource" in record || "createdBy" in record) {
    if (typeof record.senderThreadId === "string" && record.senderThreadId.trim())
      return "peer_agent";
    if (record.creationSource === "system") return "harness_system";
    if (["schedule", "cron", "watch"].includes(String(record.creationSource))) return "scheduled";
    if (
      record.createdBy === "user" &&
      ["web", "mobile", "interactive"].includes(String(record.creationSource))
    )
      return "owner";
    return "unknown";
  }
  return classifyText(text);
}

function classifyText(text: string): Sender {
  if (
    pythonRegex('^Delegated task "', "i").test(text) ||
    (pythonRegex("^\\[T3 Code:", "i").test(text) &&
      pythonRegex("sent this message, not the user", "i").test(text))
  )
    return "peer_agent";
  if (
    pythonRegex("^\\[T3 Code:", "i").test(text) &&
    pythonRegex("\\b(?:scheduled|cron|routine|heartbeat|reminder|timer)\\b", "i").test(text)
  )
    return "scheduled";
  if (pythonRegex("^\\[(?:Response:|assistant-quote-)", "i").test(text) || !text.startsWith("["))
    return "owner";
  return "unknown";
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
