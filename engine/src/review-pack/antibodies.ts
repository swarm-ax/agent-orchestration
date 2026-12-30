import { Buffer } from "node:buffer";
import { stripVTControlCharacters } from "node:util";

import { pythonRegex } from "../parity/regex.ts";
import { utf8Prefix } from "./distill.ts";

export interface PathAntibody {
  path: string;
  invariant: string;
  weight: number;
  recordedAtMs: number;
}

export interface PathAntibodyOptions {
  halfLifeMs?: number;
}

const defaultHalfLifeMs = 30 * 86_400_000;
const tokenBudget = 120;
const separator = " | ";
const oneLineSpace = pythonRegex(String.raw`^[\s\x00-\x1f\x7f-\x9f]+$`);
const nonprintable = pythonRegex(String.raw`[\p{Cc}\p{Cf}\p{Cn}\p{Cs}\p{Co}\p{Z}]`);

function normalizedPath(path: string): string {
  if (
    !path ||
    path.startsWith("/") ||
    path.includes("\0") ||
    path.includes("\\") ||
    path.includes(":") ||
    nonprintable.test(path.replaceAll(" ", ""))
  )
    return "";
  const parts = path.split("/");
  if (parts.includes("..")) return "";
  return parts.filter((part) => part !== "" && part !== ".").join("/");
}

function sanitizeInvariant(text: string): string {
  let result = "";
  let spacing = false;
  for (const char of stripVTControlCharacters(text.toWellFormed())) {
    if (oneLineSpace.test(char)) {
      spacing = result.length > 0;
    } else {
      result += (spacing ? " " : "") + char;
      spacing = false;
    }
  }
  return result;
}

function formatInvariants(invariants: readonly string[]): string {
  let remaining = tokenBudget - Buffer.byteLength(separator) * Math.max(0, invariants.length - 1);
  return invariants
    .map((invariant, index) => {
      const text = utf8Prefix(invariant, Math.floor(remaining / (invariants.length - index)));
      remaining -= Buffer.byteLength(text);
      return text.trimEnd();
    })
    .join(separator);
}

export function selectPathAntibodies(
  records: readonly PathAntibody[],
  changedPaths: readonly string[],
  nowMs: number,
  options: PathAntibodyOptions = {},
): string {
  const halfLifeMs = options.halfLifeMs ?? defaultHalfLifeMs;
  if (!Number.isFinite(halfLifeMs) || halfLifeMs <= 0 || !Number.isFinite(nowMs)) {
    throw new RangeError("Expected a finite timestamp and a positive finite half-life.");
  }
  const paths = changedPaths.map(normalizedPath).filter(Boolean);
  const ranked: { invariant: string; score: number }[] = [];
  for (const record of records) {
    const { weight, recordedAtMs } = record;
    if (!Number.isFinite(weight) || weight <= 0 || !Number.isFinite(recordedAtMs)) continue;
    const path = normalizedPath(record.path);
    if (!path || !paths.some((changed) => changed === path || changed.startsWith(`${path}/`)))
      continue;
    const invariant = sanitizeInvariant(record.invariant);
    if (!invariant) continue;
    const age = Math.max(0, nowMs - recordedAtMs);
    ranked.push({ invariant, score: Math.log2(weight) - age / halfLifeMs });
  }
  ranked.sort((left, right) => right.score - left.score);
  return formatInvariants([...new Set(ranked.map(({ invariant }) => invariant))].slice(0, 3));
}
