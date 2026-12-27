import { record } from "./contracts.ts";
import {
  extractRawId,
  splitJsonArray,
  invalidRequestReply,
  isInvalidRequestHeader,
} from "./daemon-frames.ts";

export function rpcErrorReply(
  request: unknown,
  line: string,
  code: number,
  message: string,
): string {
  if (Array.isArray(request) && request.length) {
    const items = splitJsonArray(line.slice(line.indexOf("\t") + 1));
    const replies = request
      .map((item: unknown, i) =>
        Array.isArray(item)
          ? invalidRequestReply
          : rpcErrorReply(item, "\t" + (items?.[i] ?? ""), code, message),
      )
      .filter(Boolean);
    return replies.length ? "[" + replies.join(",") + "]" : "";
  }
  if (!record(request) || isInvalidRequestHeader(request)) return invalidRequestReply;
  if (!("id" in request)) return "";
  const tab = line.indexOf("\t");
  const rawId = extractRawId(tab < 0 ? line : line.slice(tab + 1));
  if (rawId !== undefined)
    return `{"jsonrpc":"2.0","id":${rawId},"error":{"code":${code},"message":${JSON.stringify(message)}}}`;
  return JSON.stringify({ jsonrpc: "2.0", id: request.id, error: { code, message } });
}
