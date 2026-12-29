// The fleet supervisor (#615 S3b): S2a's local tick over every plans dir in
// `preferences.fleet.supervisor_plans_dirs`, reading plans through the plan index; the per-dir
// run is in supervise-dir.ts. Advisory only: it never acts on a worker or a PR.
// - Off by default (`fleet.supervisor`, AO_FLEET_SUPERVISOR): `tick` stays S2a's per-dir tick and
//   `supervise` only says so. AO_SUPERVISION=0, and AO_FLEET_SUPERVISOR=off for `supervise`,
//   return before anything is read, and a bad AO_FLEET_SUPERVISOR exits 1 with its repair before
//   assets.yaml is read.
// - `--plans-dir` narrows the run to one dir; `--snapshot` needs it once several are configured.
// - The operator turn's TTL is min(2 × tick.timer_minutes, 15) minutes; no setting of its own.
import { hostname } from "node:os";
import { dirname, join, resolve } from "node:path";

import { preference } from "../core/assets.ts";
import { fleetSettings, switchError } from "./fleet-settings.ts";
import { drainInto } from "./outbox-reader.ts";
import { LLM_ONLY, localTick, prepare, type TickResult } from "./run.ts";
import { supervisionSettings } from "./settings.ts";
import { sha256, superviseAll, type FleetOptions, type FleetRun } from "./supervise-dir.ts";
import { timerMinutes } from "./timer-units.ts";

export type { FleetOptions } from "./supervise-dir.ts";

const OFF = "fleet supervisor is off; use orch.py board --json --exceptions or per-plan tick";

export type FleetResult = TickResult | FleetRun | { status: "error"; action: string; exit: 1 };

/** `tick` (delegating while the supervisor is on) and `supervise`. */
export function runFleetTick(options: FleetOptions, verb: "tick" | "supervise"): FleetResult {
  const { env } = options;
  if (env.AO_SUPERVISION === "0") return { status: "disabled" };
  const bad = switchError(env);
  if (bad !== undefined) return { status: "error", action: bad, exit: 1 };
  if (verb === "supervise" && env.AO_FLEET_SUPERVISOR === "off")
    return { status: "skipped", notes: [OFF] };
  const ready = prepare(options);
  if ("status" in ready) return ready;
  const fleet = fleetSettings(ready.assets, ready.path, env, options.home);
  if ("error" in fleet) return { status: "error", action: fleet.error, exit: 1 };
  if (!fleet.enabled)
    return verb === "tick" ? localTick(options, ready) : { status: "skipped", notes: [OFF] };
  const notes = [...ready.settings.notes, ...fleet.notes];
  if (!ready.settings.local) return { status: "skipped", notes: [...notes, LLM_ONLY] };
  const { now } = ready;
  if (now === undefined) return { status: "error", action: "pass --now as an ISO timestamp" };
  const dirs = options.plansDir === undefined ? fleet.plansDirs : [resolve(options.plansDir)];
  if (options.snapshot !== undefined && dirs.length > 1) {
    const action =
      "pass --plans-dir with --snapshot; the fleet supervisor watches several plans dirs";
    return { status: "error", action };
  }
  const minutes = timerMinutes(preference(ready.assets, "tick.timer_minutes")).minutes;
  const { delivery } = supervisionSettings(ready.assets, []);
  const stats = { dirs: 0, plans: 0, read: 0, parsed: 0 };
  const run: FleetRun = { status: "fleet", envelopes: [], notes, errors: [], stats };
  return superviseAll(
    {
      options,
      ready: { ...ready, now },
      turns: join(dirname(resolve(ready.path)), "operator-turns"),
      ttl: Math.min(2 * minutes * 60, 900),
      owner: `supervisor:${process.pid}@${sha256(hostname()).slice(0, 8)}`,
      started: (options.clock ?? Date.now)(),
      drain: (dir, fresh) => drainInto(dir, { delivery, env: options.env }, fresh, run),
      run,
    },
    dirs,
  );
}
