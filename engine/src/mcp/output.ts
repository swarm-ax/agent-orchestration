import { Buffer } from "node:buffer";
import { join } from "node:path";

import { readReport, storeReport } from "../receipt-archive.ts";
import { distillOutput, utf8Prefix } from "../review-pack/distill.ts";
import { ToolInputError } from "./ops.ts";

export interface Bounded {
  text: string;
  omitted: number;
  sha256?: string;
}

export function bounded(directory: string, full: string, budget: number): Bounded {
  const text = utf8Prefix(full, budget);
  if (text === full) return { text, omitted: 0 };
  const omitted = Buffer.byteLength(full) - Buffer.byteLength(text);
  try {
    return { text, omitted, sha256: storeReport(directory, Buffer.from(full)).sha256 };
  } catch {
    return { text, omitted };
  }
}

function load(directory: string, sha256: string): Buffer {
  try {
    return readReport(directory, { path: join(directory, sha256), mode: "0600", sha256 });
  } catch {
    throw new ToolInputError(
      "action: pass sha256 from a truncated result; the stored output is missing or failed verification",
    );
  }
}

export function readOutput(
  directory: string,
  sha256: string,
  view: string,
  offset: number,
  budget: number,
): Record<string, unknown> {
  const bytes = load(directory, sha256);
  if (view === "errors" || view === "summary") {
    const digest = distillOutput({
      stdout: bytes.toString("utf8"),
      stderr: "",
      exitCode: view === "errors" ? 1 : 0,
      command: "",
      maxSuccessBytes: budget,
      maxFailureBytes: budget,
    });
    const stdout = view === "errors" ? digest.errorLines.join("\n") : digest.summary;
    return { stdout, total_bytes: digest.rawBytes, sha256, truncated: digest.truncated };
  }
  if (view !== "text") throw new ToolInputError("action: pass view as text, errors or summary");
  if (!Number.isSafeInteger(offset) || offset < 0 || offset > bytes.length)
    throw new ToolInputError("action: pass offset within total_bytes");
  let end = Math.min(offset + budget, bytes.length);
  while (end > offset && end < bytes.length && ((bytes[end] ?? 0) & 0xc0) === 0x80) end -= 1;
  return {
    stdout: bytes.toString("utf8", offset, end),
    total_bytes: bytes.length,
    sha256,
    next_offset: end < bytes.length ? end : null,
  };
}
