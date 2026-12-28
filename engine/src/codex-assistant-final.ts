export type CodexRecord = {
  type?: string;
  payload?: {
    type?: string;
    role?: string;
    phase?: string;
    content?: ({ type?: string; text?: string } | null)[];
    message?: string;
    turn_id?: string;
  };
};

export function assistantFinal(record: CodexRecord): string | undefined {
  const payload = record.payload;
  if (payload?.phase !== "final_answer") return undefined;
  if (
    record.type === "event_msg" &&
    payload.type === "agent_message" &&
    typeof payload.message === "string"
  ) {
    return payload.message;
  }
  if (
    record.type !== "response_item" ||
    payload.type !== "message" ||
    payload.role !== "assistant" ||
    !Array.isArray(payload.content)
  )
    return undefined;
  return payload.content
    .flatMap((item) =>
      item?.type === "output_text" && typeof item.text === "string" ? [item.text] : [],
    )
    .join("\n");
}
