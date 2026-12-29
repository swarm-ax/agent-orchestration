import process from "node:process";

import { runSupervisionCli } from "./cli.ts";

export * from "./adapter-command.ts";
export * from "./classify.ts";
export * from "./evaluate.ts";
export * from "./model.ts";
export { advanceCursor, readCursor, writeCursor, type Cursor, type CursorRow } from "./cursor.ts";
export type { SupervisionEnvelope } from "./envelope.ts";
export {
  DIGEST_KINDS,
  buildDigest,
  digestTokens,
  type DigestInput,
  type DigestRow,
} from "./digest.ts";
export { runDigestCli, type Write } from "./digest-cli.ts";
export { fleetSettings, type FleetSettings } from "./fleet-settings.ts";
export { drainOutbox, type Drain, type DrainOptions } from "./outbox-reader.ts";
export { indexPlans, type IndexOptions, type PlanIndex } from "./plan-index.ts";
export { readBounded, readPlans } from "./plans.ts";
export { runLocalTick, type TickOptions, type TickResult } from "./run.ts";
export { runFleetTick, type FleetOptions, type FleetResult } from "./supervise.ts";
export { readSnapshot, type Snapshot } from "./snapshot.ts";
export * from "./snapshot-command.ts";
export * from "./sources.ts";
export { installGuard, type GuardOptions } from "./timer-cli.ts";
export { detectScheduler, planTimer, type Runner, type TimerOptions } from "./timer-install.ts";
export { timerMinutes, type Scheduler } from "./timer-units.ts";
export { TurnError, acquireTurn, releaseTurn, type HeldTurn, type TurnRequest } from "./turn.ts";

if (import.meta.main) process.exitCode = runSupervisionCli(process.argv.slice(2), process.env);
