/**
 * Reads candidate `handback-receipt` JSON lines for a ref from the in-process ledger projection
 * when a current projection cache exists, falling back to `ledgerLines` otherwise.
 */
import { createHash } from "node:crypto";
import { lstatSync } from "node:fs";
import { isAbsolute, join } from "node:path";

import { archivesOf, ledgerLines, located } from "../commands/ledger/reader.ts";
import type { Manifest } from "../index-store/cursor.ts";
import { queryInProcessProjection } from "../index-store/in-process.ts";
import { cleanRef } from "../projection/clean-ref.ts";
import { deferNow } from "./types.ts";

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

function ledgerManifest(ledger: string): Manifest | undefined {
  const real = located(ledger, () => deferNow("the ledger cannot be reached"));
  if (real === undefined) return [];
  const archives = archivesOf(real);
  const files: Manifest = [];
  for (const path of [...archives, real]) {
    const stat = lstatSync(path, { bigint: true, throwIfNoEntry: false });
    if (!stat) {
      if (path !== real) return undefined;
      continue;
    }
    if (!stat.isFile() || stat.nlink !== 1n) return undefined;
    files.push({
      suffix: path.slice(real.length),
      dev: String(stat.dev),
      ino: String(stat.ino),
      size: Number(stat.size),
      stamp: `${stat.mtimeNs}:${stat.ctimeNs}`,
    });
  }
  return files;
}

function projectedRows(
  ledger: string,
  vars: Readonly<Record<string, string | undefined>>,
  ref: string,
): string[] | undefined {
  const cacheDir = cacheDirFor(ledger, vars);
  if (cacheDir === undefined) return undefined;
  const files = ledgerManifest(ledger);
  if (files === undefined || files.length === 0) return undefined;
  const result = queryInProcessProjection(
    { ledger, cacheDir, files },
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
