/**
 * Captures safe, privacy-preserving metadata about a thrown handler error for `engine-calls`
 * telemetry (#618). Only a bounded constructor name (`NonError` for non-`Error` values) and an
 * errno-style `code` are kept — never messages, paths, arguments, or stack traces.
 */
import { pythonRegex } from "../../parity/regex.ts";

const SAFE_CLASS = pythonRegex(String.raw`\A[A-Za-z_$][A-Za-z0-9_$]{0,63}\Z`);
const SAFE_CODE = pythonRegex(String.raw`\A[A-Z0-9_]{1,32}\Z`);

export interface HandlerErrorInfo {
  errClass: string;
  errCode?: string | undefined;
}

let lastHandlerError: HandlerErrorInfo | undefined;

/**
 * Extracts only the bounded error class name (`NonError` if not an `Error` instance) and an
 * errno-style string `code` matching `\A[A-Z0-9_]{1,32}\Z`. Never reads `message` or `stack`.
 */
function classifyHandlerError(error: unknown): HandlerErrorInfo {
  try {
    if (!(error instanceof Error)) return { errClass: "NonError" };
  } catch {
    return { errClass: "NonError" };
  }
  let errClass = "Error";
  let errCode: string | undefined;
  try {
    const rawName = (error.constructor as { name?: unknown } | undefined)?.name;
    if (typeof rawName === "string" && SAFE_CLASS.test(rawName)) errClass = rawName;
  } catch {
    errClass = "Error";
  }
  try {
    const rawCode = "code" in error ? (error as { code?: unknown }).code : undefined;
    if (typeof rawCode === "string" && SAFE_CODE.test(rawCode)) errCode = rawCode;
  } catch {
    errCode = undefined;
  }
  return errCode === undefined ? { errClass } : { errClass, errCode };
}

/** Records the last thrown handler error for the synchronous `dispatch` call in progress. */
export function noteHandlerError(error: unknown): void {
  lastHandlerError = classifyHandlerError(error);
}

/** Clears any previously noted handler error before or after a dispatch call. */
export function resetHandlerError(): void {
  lastHandlerError = undefined;
}

/** Reads and clears the last noted handler error, if any. */
export function takeHandlerError(): HandlerErrorInfo | undefined {
  const found = lastHandlerError;
  lastHandlerError = undefined;
  return found;
}
