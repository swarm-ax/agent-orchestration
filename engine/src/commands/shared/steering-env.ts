// The one `steering variable` guard: which of the caller's variables make Python answer otherwise.
// `AO_*` is an explicit list of what `skills/agent-orchestration/scripts` reads. The launcher
// switches (`AO_ALLOW_PYTHON`, `AO_ENGINE`, `AO_NATIVE`, `AO_PYTHON_CLI`) only pick the runtime, and `ORCH_BIN` only
// locates the engine for a structured plan store, which `host/assets.ts` defers before any write.
import { isGitStateEnv } from "../../core/git-exec.ts";
import { SKILL_DIR_ENV } from "../../skill-dir.ts";

/** Ledger caches and index, forge observations, host identity and idempotency retention. */
export const STATE_READS: readonly string[] = [
  "AO_FORGE_OBSERVER_CACHE",
  "AO_HOST_ID",
  "AO_IDEMPOTENCY_RETENTION_DAYS",
  "AO_LEDGER_CACHE",
  "AO_LEDGER_INDEX",
  "AO_NO_DAEMON",
];

/** The batch tick answers the same with the daemon or the ledger cache switched off. */
export const TICK_READS: readonly string[] = STATE_READS.filter(
  (name) => name !== "AO_NO_DAEMON" && name !== "AO_LEDGER_CACHE",
);

const absolute = (value: string): boolean => value.startsWith("/");
/** The launcher variables `board` admits only with the values `bin/orch` itself exports. */
const LAUNCHER: Readonly<Record<string, (value: string) => boolean>> = {
  AO_ALLOW_PYTHON: (value) => value === "" || value === "0" || value === "1",
  AO_ENGINE: (value) => ["", "python", "hybrid", "ts"].includes(value),
  AO_ENGINE_DIR: absolute,
  AO_PYTHON_CLI: absolute,
  [SKILL_DIR_ENV]: absolute,
};

/** True when a launcher variable holds a value `board` would not export. */
export const hasForeignLauncher = (env: Readonly<Record<string, string | undefined>>): boolean =>
  Object.entries(LAUNCHER).some(
    ([name, exported]) => Object.hasOwn(env, name) && !exported(env[name] ?? ""),
  );

const orchestration = (name: string): boolean =>
  name.startsWith("AGENT_ORCHESTRATION_") && name !== "AGENT_ORCHESTRATION_ASSETS";

/** True when `env` sets one of `reads`, a Git state variable or an orchestration override. */
export function hasSteeringEnv(
  env: Readonly<Record<string, string | undefined>> | undefined,
  reads: readonly string[] = STATE_READS,
): boolean {
  return Object.keys(env ?? {}).some(
    (name) => reads.includes(name) || orchestration(name) || isGitStateEnv(name),
  );
}
