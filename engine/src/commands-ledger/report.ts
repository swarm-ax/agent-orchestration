/**
 * `orch.py report` for an event one plain ledger file already records: Python then prints
 * `action: none` and appends nothing. A new event defers: Python holds `<ledger>.reports.lock` (a
 * `flock` the engine cannot take) around its duplicate check, so only Python may append the row.
 */
import { closeSync, constants, fstatSync, openSync, readdirSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";

import { safeRef } from "../commands/ledger/attempt.ts";
import { ledgerPath } from "../commands/ledger/store.ts";
import { readIfPresent } from "../commands/ops/files.ts";
import { isAbsent } from "../commands/shared/sandbox.ts";
import { parseFlags, text, type Spec } from "./argv.ts";
import { repoName } from "./checkout.ts";
import { climbs } from "./sandbox.ts";
import { deferNow, guarded, handled, type LedgerCommandResult, type LedgerEnv } from "./types.ts";

const REPORT: Spec = {
  command: "report",
  valued: { "--event": null, "--kind": ["update", "ack", "resource-release", "no-reply"] },
  switches: [],
  required: ["--event", "--kind"],
};

/** Whether a `report` row for this repository and event is already there. */
function recorded(ledger: string, repo: string, event: string): boolean {
  const body = readIfPresent(ledger, 2 * 1024 * 1024) ?? "";
  // Every line is parsed, so a torn or damaged ledger throws and defers.
  const rows = body.split("\n").filter((line, at, all) => line !== "" || at < all.length - 1);
  const found = rows.map((line) => {
    const row = JSON.parse(line) as unknown;
    if (row === null || typeof row !== "object" || Array.isArray(row))
      return deferNow("ledger row is not an object");
    const fields = new Map(Object.entries(row));
    return (
      fields.get("event") === "report" && fields.get("repo") === repo && fields.get("ref") === event
    );
  });
  return found.includes(true);
}

/**
 * Python opens `<ledger>.reports.lock`, then the SQLite lock `<ledger>.reports.lock.sqlite`, before
 * it reads a row and refuses when it cannot. A lock that is absent (Python creates it), not a plain
 * file or not openable for writing is Python's to answer.
 */
function requireReportsLock(ledger: string): void {
  const { O_RDWR, O_APPEND, O_NOFOLLOW, O_NONBLOCK } = constants;
  for (const lock of [`${ledger}.reports.lock`, `${ledger}.reports.lock.sqlite`]) {
    let fd = -1;
    let plain = false;
    try {
      fd = openSync(lock, O_RDWR | O_APPEND | O_NOFOLLOW | O_NONBLOCK);
      plain = fstatSync(fd).isFile();
    } catch {
      // ENOENT, EISDIR, ELOOP, EACCES, ...: all end in the deferral below
    }
    if (fd >= 0) closeSync(fd);
    if (!plain) deferNow("the report lock needs Python");
  }
}

export function runReport(argv: readonly string[], env: LedgerEnv): LedgerCommandResult {
  return guarded(() => {
    const flags = parseFlags(REPORT, argv);
    const assets = resolve(env.cwd, env.assetsPath);
    if (env.assetsPath.startsWith("~") || climbs(env.assetsPath) || !isAbsent(assets))
      deferNow("assets present or unreadable");
    const event = text(flags, "--event");
    if (!safeRef(event)) deferNow("event id needs Python");
    const repo = repoName(env);
    const real = ledgerPath(join(dirname(assets), "ledger.jsonl"));
    const segments = [".archive", ".rollup"].map((suffix) => basename(real) + suffix);
    if (readdirSync(dirname(real)).some((name) => segments.some((start) => name.startsWith(start))))
      deferNow("rotated ledger");
    if (!recorded(real, repo, event))
      deferNow("a report appends to the ledger and only Python holds its report lock");
    requireReportsLock(real);
    return handled(0, ["action: none"]);
  });
}
