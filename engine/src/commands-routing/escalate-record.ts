import { lstatSync, statSync } from "node:fs";
import { dirname, resolve } from "node:path";

import { signal } from "../commands/board/friction-signal.ts";
import { AppendFailed, ledgerPath, LEDGER_LOCK } from "../commands/ledger/store.ts";
import { skillVersion } from "../commands/ops/usage-store.ts";
import { reviewWriter, type ReviewWrite } from "../commands/review/review-append.ts";
import { evidenceChanged, watchEffect } from "./escalate-effect.ts";
import {
  escalationFollow,
  escalationRows,
  escalationStamp,
  type RecordCall,
} from "./escalate-receipt.ts";
import { ledgerOf, runInputs, type SelectHost } from "./record-state.ts";
import { deferNow, handled, action, type RoutingEnv, type RoutingResult } from "./types.ts";

const CHANGED = "identity evidence changed before admission";

/** `changed`: Python refuses the rows when the files of the working directory moved under the lock. */
type Written = "written" | "failed" | "changed";

/** Both rows share the ledger writer's lock and one append. */
export function recordEscalation(
  given: RecordCall,
  host: SelectHost,
  env: RoutingEnv,
): { follow: string } | { refused: (ledger: string) => RoutingResult } {
  const run =
    runInputs({ ...given.call, runId: given.runId }, host).runId ??
    deferNow("escalation needs a run ID");
  const { receipt, companion } = escalationRows(given, escalationStamp(host, env), run);
  const follow = escalationFollow(given, run);
  const written = appendEscalation(host, env, receipt, companion);
  if (written === "written") return { follow };
  return { refused: written === "changed" ? evidenceChanged : writeError };
}

export function recordCap(
  host: SelectHost,
  env: RoutingEnv,
  repo: string,
  ref: string,
  role: string,
): boolean {
  const row = signal("escalate", ["cap", "escalate", role], escalationStamp(host, env), {
    repo,
    ref,
    component: "skill:agent-orchestration",
  });
  return appendEscalation(host, env, row) === "written";
}

function appendEscalation(
  host: SelectHost,
  env: RoutingEnv,
  row: Parameters<ReviewWrite>[0],
  companion?: Parameters<ReviewWrite>[0],
): Written {
  const ledger = ledgerOf(host);
  const assets = resolve(env.cwd, env.assetsPath);
  const file = host.journal.readFile(assets);
  if (file.kind !== "file") deferNow("escalation ledger or assets need Python");
  if (lstatSync(dirname(ledger), { throwIfNoEntry: false }) === undefined)
    deferNow("escalation ledger directory does not exist");
  if (statSync(ledger + LEDGER_LOCK, { throwIfNoEntry: false })?.isDirectory() === true)
    return "failed";
  if (env.env.TZ !== process.env.TZ) deferNow("the time zone needs Python");
  const writer = reviewWriter(
    ledger,
    { map: host.assets, text: file.bytes.toString("utf8") },
    { env: env.env, skillVersion: skillVersion() },
  );
  writer.check();
  // Every other input is settled here, before the lock, as Python settles it.
  const effect = watchEffect(env.cwd, [ledger, assets]);
  if (!host.journal.verify()) deferNow("escalation inputs changed");
  const lock = ledgerPath(ledger, true) + LEDGER_LOCK;
  const lockBefore = lstatSync(lock, { throwIfNoEntry: false });
  const state = { began: false };
  try {
    const held = writer(
      row,
      () => {
        // A cap records one friction row, which Python appends without reading anything again.
        if (companion === undefined) return undefined;
        // A file it can no longer read fails the write, so an error here must not defer.
        state.began = true;
        const checkoutMoved = effect.checkoutMoved();
        const inputsMoved = effect.inputsMoved();
        state.began = false;
        if (checkoutMoved) return CHANGED;
        return !inputsMoved || host.journal.verify() ? undefined : "escalation inputs changed";
      },
      () => {
        state.began = true;
      },
      companion,
    );
    if (held === CHANGED) return "changed";
    if (held !== undefined) deferNow(held);
  } catch (error) {
    // Initializing a permanent lock can change the host even when admission fails.
    const lockAfter = lstatSync(lock, { throwIfNoEntry: false });
    if (
      state.began ||
      error instanceof AppendFailed ||
      lockAfter?.mtimeMs !== lockBefore?.mtimeMs ||
      lockAfter?.ino !== lockBefore?.ino
    )
      return "failed";
    return deferNow(error instanceof Error ? error.message : "escalation write needs Python");
  }
  return "written";
}

export function writeError(ledger: string): RoutingResult {
  return handled(1, [
    `error: cannot record escalation in ${ledger}`,
    action(`restore write access to the ledger and its lock at ${ledger} and rerun escalate`),
  ]);
}
