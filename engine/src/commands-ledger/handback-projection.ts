/**
 * Reads candidate `handback-receipt` JSON lines for a ref from the in-process ledger projection
 * when a current projection cache exists, falling back to `ledgerLines` otherwise.
 */
import { createHash } from "node:crypto";
import { lstatSync } from "node:fs";
import { isAbsolute, join } from "node:path";

import { ledgerLines, located, suffixesOf } from "../commands/ledger/reader.ts";
import type { Manifest } from "../index-store/cursor.ts";
import {
  checkCacheDir,
  isFreshGenerationReadOnly,
  isPrivateFile,
} from "../index-store/in-process-guards.ts";
import { queryInProcessProjection } from "../index-store/in-process.ts";
import { pythonRegex } from "../parity/regex.ts";
import { cleanRef } from "../projection/clean-ref.ts";
import { deferNow } from "./types.ts";

const DECISION_ARCHIVE = pythonRegex(String.raw`^\.(?:archive|rollup)-[0-9]{16}\Z`);
const USAGE_ARCHIVE = pythonRegex(String.raw`^\.usage\.jsonl\.(?:archive|rollup)-[0-9]{16}\Z`);

function cacheDirFor(
  ledger: string,
  vars: Readonly<Record<string, string | undefined>>,
): string | undefined {
  const xdg = vars.XDG_CACHE_HOME;
  const home = vars.HOME;
  const base =
    xdg !== undefined && xdg.length > 0
      ? xdg
      : home !== undefined && home.length > 0
        ? join(home, ".cache")
        : undefined;
  if (base === undefined || !isAbsolute(base)) return undefined;
  const hash = createHash("sha256").update(ledger, "utf8").digest("hex");
  return join(base, "agent-orchestration", "ledger", hash, "v1");
}

function segmentSuffixes(real: string): string[] {
  const suffixes = suffixesOf(real);
  const decision = suffixes.filter((s) => DECISION_ARCHIVE.test(s)).sort();
  const usage = suffixes.filter((s) => USAGE_ARCHIVE.test(s)).sort();
  return [
    ...decision,
    "",
    ...usage,
    ...(suffixes.includes(".usage.jsonl") ? [".usage.jsonl"] : []),
    ...(suffixes.includes(".order") ? [".order"] : []),
  ];
}

function ledgerManifest(ledger: string): Manifest | undefined {
  const real = located(ledger, () => deferNow("the ledger cannot be reached"));
  if (real === undefined) return [];
  const files: Manifest = [];
  for (const suffix of segmentSuffixes(real)) {
    const stat = lstatSync(real + suffix, { bigint: true, throwIfNoEntry: false });
    if (!stat) {
      if (suffix !== "") return undefined;
      continue;
    }
    if (!stat.isFile() || stat.nlink !== 1n) return undefined;
    files.push({
      suffix,
      dev: String(stat.dev),
      ino: String(stat.ino),
      size: Number(stat.size),
      stamp: `${stat.mtimeNs}:${stat.ctimeNs}`,
    });
  }
  return files;
}

function hasCurrentPointer(cacheDir: string): boolean {
  try {
    if (checkCacheDir(cacheDir) !== null) return false;
    const ptr = lstatSync(join(cacheDir, "current"), { throwIfNoEntry: false });
    return ptr !== undefined && isPrivateFile(ptr) && ptr.size > 0 && ptr.size <= 1024;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOTDIR" || code === "ENOENT") return false;
    throw error;
  }
}

function projectedRows(
  ledger: string,
  vars: Readonly<Record<string, string | undefined>>,
  ref: string,
): string[] | undefined {
  const cacheDir = cacheDirFor(ledger, vars);
  if (cacheDir === undefined || !hasCurrentPointer(cacheDir)) return undefined;
  const files = ledgerManifest(ledger);
  if (files === undefined || files.length === 0) return undefined;
  if (!isFreshGenerationReadOnly(cacheDir, ledger, files)) return undefined;
  const result = queryInProcessProjection(
    { ledger, cacheDir, files, refresh: false },
    { kind: "ref", key: cleanRef(ref) },
  );
  if (result.status !== "ok") return undefined;
  const rawRows = result.value.rows;
  if (!Array.isArray(rawRows)) return undefined;
  const texts: string[] = [];
  for (const item of rawRows) {
    if (
      item === null ||
      typeof item !== "object" ||
      typeof (item as { bytes?: unknown }).bytes !== "string"
    )
      return undefined;
    texts.push(Buffer.from((item as { bytes: string }).bytes, "base64").toString("utf8"));
  }
  return texts;
}

function* scanLines(path: string, ref: string): Generator<string> {
  for (const line of ledgerLines(path, {
    events: ["handback-receipt"],
    refs: [ref],
    stable: true,
  }))
    yield line.text;
}

export function handbackReceiptLines(
  ledger: string,
  ref: string,
  useIndex: boolean,
  vars: Readonly<Record<string, string | undefined>>,
): Iterable<string> {
  if (useIndex) {
    const indexed = projectedRows(ledger, vars, ref);
    if (indexed !== undefined) return indexed;
    if (vars.AO_LEDGER_INDEX === "1") deferNow("handback query may update the ledger projection");
  }
  return scanLines(ledger, ref);
}
