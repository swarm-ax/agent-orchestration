import { lstatSync, statSync } from "node:fs";
import { dirname, resolve } from "node:path";

import { signal } from "../commands/board/friction-signal.ts";
import { localStamp } from "../commands/ledger/clock.ts";
import { AppendFailed, ledgerPath, LEDGER_LOCK } from "../commands/ledger/store.ts";
import { skillVersion } from "../commands/ops/usage-store.ts";
import { reviewWriter, type ReviewWrite } from "../commands/review/review-append.ts";
import { escalationFollow, escalationRows, type RecordCall } from "./escalate-receipt.ts";
import { ledgerOf, runInputs, type SelectHost } from "./record-state.ts";
import { deferNow, handled, action, type RoutingEnv, type RoutingResult } from "./types.ts";

const stamp = (host: SelectHost, env: RoutingEnv): string =>
  env.clock?.stamp ?? localStamp(new Date(host.now.ms));

/** Both rows share the ledger writer's lock and one append. */
export function recordEscalation(
  given: RecordCall,
  host: SelectHost,
  env: RoutingEnv,
): { follow: string } | { failed: true } {
  const run =
    runInputs({ ...given.call, runId: given.runId }, host).runId ??
    deferNow("escalation needs a run ID");
  const { receipt, companion } = escalationRows(given, stamp(host, env), run);
  const follow = escalationFollow(given, run);
  return appendEscalation(host, env, receipt, companion) ? { follow } : { failed: true };
}

export function recordCap(
  host: SelectHost,
  env: RoutingEnv,
  repo: string,
  ref: string,
  role: string,
): boolean {
  const row = signal("escalate", ["cap", "escalate", role], stamp(host, env), {
    repo,
    ref,
    component: "skill:agent-orchestration",
  });
  return appendEscalation(host, env, row);
}

function appendEscalation(
  host: SelectHost,
  env: RoutingEnv,
  row: Parameters<ReviewWrite>[0],
  companion?: Parameters<ReviewWrite>[0],
): boolean {
  const ledger = ledgerOf(host);
  const file = host.journal.readFile(resolve(env.cwd, env.assetsPath));
  if (file.kind !== "file") deferNow("escalation ledger or assets need Python");
  if (lstatSync(dirname(ledger), { throwIfNoEntry: false }) === undefined)
    deferNow("escalation ledger directory does not exist");
  if (statSync(ledger + LEDGER_LOCK, { throwIfNoEntry: false })?.isDirectory() === true)
    return false;
  if (env.env.TZ !== process.env.TZ) deferNow("the time zone needs Python");
  const writer = reviewWriter(
    ledger,
    { map: host.assets, text: file.bytes.toString("utf8") },
    { env: env.env, skillVersion: skillVersion() },
  );
  writer.check();
  if (!host.journal.verify()) deferNow("escalation inputs changed");
  const lock = ledgerPath(ledger, true) + LEDGER_LOCK;
  const lockBefore = lstatSync(lock, { throwIfNoEntry: false });
  const state = { began: false };
  try {
    const held = writer(
      row,
      () => (host.journal.verify() ? undefined : "escalation inputs changed"),
      () => {
        state.began = true;
      },
      companion,
    );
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
      return false;
    return deferNow(error instanceof Error ? error.message : "escalation write needs Python");
  }
  return true;
}

export function writeError(ledger: string): RoutingResult {
  return handled(1, [
    `error: cannot record escalation in ${ledger}`,
    action(`restore write access to the ledger and its lock at ${ledger} and rerun escalate`),
  ]);
}
