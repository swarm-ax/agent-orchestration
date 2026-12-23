/**
 * `orch.py report` for one plain ledger file: no assets, no repository policy, no plan. The row is
 * appended under the ledger writers' lock, where the duplicate check also runs.
 */
import { readdirSync } from "node:fs";
import { basename, dirname, join } from "node:path";

import { localIdentity, safeRef } from "../commands/ledger/attempt.ts";
import {
  assetsBeside,
  sealed,
  stampOf,
  type LedgerMutationEnv,
} from "../commands/ledger/common.ts";
import { appendLine, AppendFailed, ledgerPath } from "../commands/ledger/store.ts";
import { readIfPresent } from "../commands/ops/files.ts";
import { parseFlags, text, type Spec } from "./argv.ts";
import { callerEnv, repoName } from "./checkout.ts";
import { deferNow, guarded, handled, type LedgerCommandResult, type LedgerEnv } from "./types.ts";

const REPORT: Spec = {
  command: "report",
  valued: {
    "--event": null,
    "--kind": ["update", "ack", "resource-release", "no-reply"],
    "--now": null,
  },
  switches: [],
  required: ["--event", "--kind"],
};
class Seen extends Error {}

/** Whether a `report` row for this repository and event is already there. */
function recorded(ledger: string, repo: string, event: string): boolean {
  const body = readIfPresent(ledger, 2 * 1024 * 1024) ?? "";
  return body.split("\n").some((line, at, all) => {
    if (line === "" && at === all.length - 1) return false;
    const row = JSON.parse(line) as unknown;
    if (row === null || typeof row !== "object" || Array.isArray(row))
      return deferNow("ledger row is not an object");
    const fields = new Map(Object.entries(row));
    return (
      fields.get("event") === "report" && fields.get("repo") === repo && fields.get("ref") === event
    );
  });
}

/** Appends the row unless the event is already recorded; true when it was. */
function record(real: string, row: Record<string, unknown>, env: LedgerMutationEnv): boolean {
  const line = JSON.stringify({ ...row, ...sealed(env) }) + "\n";
  try {
    appendLine(real, line, env.durable !== false, () => {
      if (recorded(real, String(row.repo), String(row.ref))) throw new Seen();
    });
  } catch (error) {
    if (error instanceof Seen) return true;
    throw error;
  }
  return false;
}

export function runReport(argv: readonly string[], env: LedgerEnv): LedgerCommandResult {
  return guarded(() => {
    const flags = parseFlags(REPORT, argv);
    const caller = callerEnv(env);
    const assets = assetsBeside(caller);
    const event = text(flags, "--event");
    const kind = text(flags, "--kind");
    if (!safeRef(event)) deferNow("event id needs Python");
    const repo = repoName(env.cwd);
    const ts = stampOf(flags, caller);
    const ledger = join(dirname(assets), "ledger.jsonl");
    const real = ledgerPath(ledger);
    const segments = [".archive", ".rollup"].map((suffix) => basename(real) + suffix);
    if (readdirSync(dirname(real)).some((name) => segments.some((start) => name.startsWith(start))))
      deferNow("rotated ledger");
    // Without a policy or assets every kind but an update is silent.
    const silent = kind !== "update";
    const row = {
      event: "report",
      ts,
      repo,
      ref: event,
      kind,
      silent,
      ref_identity: localIdentity(repo, event),
    };
    let seen: boolean;
    try {
      seen = record(real, row, caller);
    } catch (error) {
      if (!(error instanceof AppendFailed)) throw error;
      return handled(
        1,
        [],
        `error: ${error.message}\naction: inspect ${ledger} before any rerun\n`,
      );
    }
    const next =
      seen || silent
        ? "none"
        : "report once in the owner's message language; then run orch.py board --mine '<your-thread-id>'";
    return handled(0, [`action: ${next}`]);
  });
}
