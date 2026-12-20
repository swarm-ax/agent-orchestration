import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import { stripVTControlCharacters } from "node:util";

import { pythonRegex } from "../parity/regex.ts";

export interface DistillInput {
  stdout: string;
  stderr: string;
  exitCode: number;
  command: string;
  maxSuccessBytes?: number;
  maxFailureBytes?: number;
}

export interface DistillResult {
  ok: boolean;
  exitCode: number;
  digestSha256: string;
  rawBytes: number;
  summary: string;
  truncated: boolean;
  errorLines: string[];
}

const successLimit = 1536;
const failureLimit = 4096;
const failureSignal = pythonRegex(
  String.raw`(?:error|exception)\b|\b(?:fail(?:ed|s|ure|ures|ing)?|assertion|traceback)\b`,
  "i",
);

export function utf8Prefix(value: string, budget: number): string {
  let bytes = 0;
  let length = 0;
  for (const char of value) {
    bytes += Buffer.byteLength(char);
    if (bytes > budget) break;
    length += char.length;
  }
  return value.slice(0, length).toWellFormed();
}

function cleanLines(text: string): string[] {
  return stripVTControlCharacters(text)
    .replaceAll("\r\n", "\n")
    .replaceAll("\r", "\n")
    .split("\n")
    .map((line) => line.trim().toWellFormed())
    .filter(Boolean);
}

function render(rows: readonly string[], budget: number): { summary: string; truncated: boolean } {
  const kept: string[] = [];
  let remaining = budget;
  for (const row of rows) {
    const lineBudget = remaining - Number(kept.length > 0);
    if (lineBudget < 1) return { summary: kept.join("\n"), truncated: true };
    const line = utf8Prefix(row, lineBudget);
    if (line) kept.push(line);
    if (line !== row) return { summary: kept.join("\n"), truncated: true };
    remaining = lineBudget - Buffer.byteLength(line);
  }
  return { summary: kept.join("\n"), truncated: false };
}

function selectRows(input: DistillInput, ok: boolean) {
  const stdout = cleanLines(input.stdout);
  const stderr = cleanLines(input.stderr);
  const lines = ok ? [...stdout, ...stderr] : [...stderr, ...stdout];
  const signals = new Map<string, string>();
  const generic: string[] = [];
  for (const line of lines) {
    const match = ok ? null : failureSignal.exec(line);
    if (match === null) {
      generic.push(line);
    } else if (!signals.has(line)) {
      const start = Math.max(0, match.index - 80);
      signals.set(line, utf8Prefix(line.slice(start).toWellFormed(), 512));
    }
  }
  const diagnostics = [...signals.values()];
  const errorLines = render(diagnostics, failureLimit).summary.split("\n").filter(Boolean);
  const command = cleanLines(input.command).join(" ");
  const rows = [...diagnostics, ...(command ? [`$ ${command}`] : []), ...generic];
  const clippedSignal = [...signals].some(([line, excerpt]) => line !== excerpt);
  return { errorLines, rows, clippedSignal };
}

export function distillOutput(input: DistillInput): DistillResult {
  const { stdout, stderr, exitCode } = input;
  const ok = exitCode === 0;
  const limit = ok ? successLimit : failureLimit;
  const requested = (ok ? input.maxSuccessBytes : input.maxFailureBytes) ?? limit;
  if (!Number.isSafeInteger(requested) || requested < 0) {
    throw new RangeError("The summary budget must be a non-negative safe integer.");
  }
  const { errorLines, rows, clippedSignal } = selectRows(input, ok);
  const { summary, truncated } = render(rows, Math.min(requested, limit));
  const digestSha256 = createHash("sha256")
    .update(stdout)
    .update("\0")
    .update(stderr)
    .digest("hex");
  return {
    ok,
    exitCode,
    digestSha256,
    rawBytes: Buffer.byteLength(stdout) + Buffer.byteLength(stderr),
    summary,
    truncated: truncated || clippedSignal,
    errorLines,
  };
}
