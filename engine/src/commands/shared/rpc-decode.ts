import { record } from "../../contracts.ts";
import { pythonRegex } from "../../parity/regex.ts";
// Decodes a JSON-RPC request with Python's number limits.
import { floatRepr } from "../landing/forge/py-json.ts";

const floating = pythonRegex("[.eE]");
const tokens = pythonRegex(
  String.raw`"(?:[^"\x5c]|\x5c.)*"|-?[0-9]+(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?`,
  "g",
);
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

// Count overflow even behind duplicate keys. Python discards only overflows that
// survive decoding as the immediate id of a top-level request.
export function decode(raw: Uint8Array): unknown {
  const text = decoder.decode(raw);
  let rejected = 0;
  for (const match of text.matchAll(tokens)) {
    const token = match[0];
    if (!token.startsWith('"') && overflow(token)) rejected++;
  }
  const bad = Symbol();
  const request: unknown = JSON.parse(
    text,
    (_key: string, value: unknown, ctx: { source?: string }) => {
      if (typeof value !== "number") return value;
      const token = ctx.source ?? "";
      if (overflow(token)) return bad;
      if (!Number.isFinite(value)) return nullId;
      return JSON.rawJSON(floating.test(token) ? floatRepr(value) : token === "-0" ? "0" : token);
    },
  );
  const items: unknown[] = Array.isArray(request) ? request : [request];
  for (const item of items) if (record(item) && item.id === bad) rejected--;
  if (rejected !== 0) throw new SyntaxError();
  return request;
}
const nullId = Symbol("integer id outside float range");
function overflow(token: string): boolean {
  return floating.test(token)
    ? !Number.isFinite(Number(token))
    : token.length > 4300 + Number(token.startsWith("-"));
}
