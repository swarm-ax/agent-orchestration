import { pythonRegex } from "../parity/regex.ts";

const LINUX = ["linux-x64-gnu", "linux-x64-musl", "linux-arm64-gnu", "linux-arm64-musl"];
export const TARGETS: readonly string[] = [...LINUX, "darwin-arm64"];
const REASONS = [
  "blocked",
  "error",
  "lock_busy",
  "not_published",
  "offline",
  "pin_mismatch",
  "provenance",
  "sandbox",
  "sha_mismatch",
  "skew",
  "unsupported",
] as const;
export type Reason = (typeof REASONS)[number];

export class InstallError extends Error {
  readonly reason: Reason;
  constructor(reason: Reason, message: string) {
    super(message);
    this.reason = reason;
  }
}

const NUMBER = "(?:0|[1-9][0-9]{0,8})";
const PRERELEASE = "(?:-[0-9A-Za-z]{1,16}(?:\\.[0-9A-Za-z]{1,16}){0,2})?";
export const VERSION = pythonRegex(`\\A${NUMBER}\\.${NUMBER}\\.${NUMBER}${PRERELEASE}\\Z`);
export const SHA256 = pythonRegex("\\A[0-9a-f]{64}\\Z");

export const matches = (value: unknown, pattern: RegExp): value is string =>
  typeof value === "string" && pattern.test(value);
export const isVersion = (value: unknown): value is string => matches(value, VERSION);
export const isSha256 = (value: unknown): value is string => matches(value, SHA256);
export const isTarget = (value: unknown): value is string => TARGETS.some((name) => name === value);
export const isReason = (value: unknown): value is Reason => REASONS.some((name) => name === value);
