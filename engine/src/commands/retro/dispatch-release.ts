import { flagText, parseFlags, type Spec } from "../../commands-retro/argv.ts";
import {
  deferNow,
  handled,
  type RetroCommandResult,
  type RetroEnv,
} from "../../commands-retro/types.ts";
import { stampOf } from "../ledger/common.ts";
import { isAbsent } from "../shared/sandbox.ts";
import { active, snapshot } from "./dispatch-decide.ts";
import { prepareRetroWrite, withRetroLock } from "./dispatch.ts";
import { dispatchIdentity, dispatchRef, releaseRows, type Row } from "./ledger.ts";
import { locate } from "./locate.ts";
import { isIllegalTransition, updated } from "./reservations.ts";

const RESTORE = "action: restore access to the retro ledger and rerun retro-check";
const CHANGED = "action: the ledger changed during the check; rerun retro-check";
const RELEASE_MISSING =
  "action: pass the reservation's --dispatch ref and its --claim if it has one";

const RELEASE_SPEC: Spec = {
  command: "retro-check",
  usageTail: " (scale: --full --help)",
  valued: {
    "--repo": null,
    "--dispatch": null,
    "--claim": null,
    "--signature": null,
    "--now": null,
    "--assets": null,
    "--ledger": null,
  },
  switches: ["--release"],
  required: ["--repo"],
  exclusive: [],
};

function nowFromFlags(
  flags: ReturnType<typeof parseFlags>,
  env: RetroEnv,
): { ts: string; now: number } {
  const wall = Date.now();
  const vars = env.env ?? {};
  const ts = stampOf(flags, {
    ...env,
    env: vars,
    skillVersion: env.skillVersion ?? "",
    now: () => new Date(wall),
  });
  return { ts, now: flags.has("--now") ? Date.parse(ts) : wall };
}

function findReleaseMatch(
  rows: readonly Row[],
  ref: string,
  claim: string | undefined,
  signature: string | undefined,
  now: number,
): Row | undefined {
  const latest = snapshot(rows, now);
  const wantClaim = claim ?? null;
  let best: Row | undefined;
  let bestActive = false;
  for (const row of Array.from(latest.values()).reverse()) {
    if (row.ref !== ref) continue;
    if ((row.claim ?? null) !== wantClaim) continue;
    if (signature !== undefined && row.signature !== signature) continue;
    const isActive = active(row, now);
    if (best === undefined || (isActive && !bestActive)) {
      best = row;
      bestActive = isActive;
    }
  }
  return best;
}

export function runReleaseDispatch(argv: readonly string[], env: RetroEnv): RetroCommandResult {
  const flags = parseFlags(RELEASE_SPEC, argv);
  const dispatch = flagText(flags, "--dispatch");
  if (dispatch === undefined || !flags.has("--release")) deferNow("not a dispatch release");
  const at = locate(flags, env);
  const { repo, ledger } = at;
  const ref = dispatchRef(dispatch);
  const claim = flagText(flags, "--claim");
  const signature = flagText(flags, "--signature");
  if (isAbsent(ledger)) deferNow("ledger absent");
  const match = (): {
    row: Row | undefined;
    exact: boolean;
    clock: { ts: string; now: number };
  } => {
    const { rows, inexact } = releaseRows(ledger, repo);
    const clock = nowFromFlags(flags, at.env);
    const row = findReleaseMatch(rows, ref, claim, signature, clock.now);
    return { row, exact: row === undefined || !inexact.has(row), clock };
  };
  const prior = match();
  const writes = ["reserved", "confirmed"].includes(String(prior.row?.reservation_state));
  if (writes && !prior.exact) deferNow("reservation row needs Python json");
  // Validate the writer before creating the lock. Only a newly arrived reservation
  // can require a writer we did not already prepare.
  const prepared = writes ? prepareRetroWrite(at.env, ledger) : undefined;
  const release = (): RetroCommandResult => {
    const { row, exact, clock } = match();
    if (row === undefined) return handled(1, [RELEASE_MISSING]);
    const result = updated(row, "release", clock.ts);
    if (isIllegalTransition(result))
      return handled(0, [`ok: dispatch reservation for ${ref} already expired`]);
    if (row.reservation_state === "released")
      return handled(0, [`ok: released dispatch reservation for ${ref}`]);
    if (!exact) return handled(1, [CHANGED]);
    const write = prepared ?? prepareRetroWrite(at.env, ledger);
    try {
      write(
        Object.hasOwn(result, "ref_identity") || result.component === "skill:agent-orchestration"
          ? result
          : { ...result, ref_identity: dispatchIdentity(repo, ref) },
      );
    } catch {
      return handled(1, [RESTORE]);
    }
    return handled(0, [`ok: released dispatch reservation for ${ref}`]);
  };
  return withRetroLock(at.env, ledger, () => {
    // The lock exists now, so nothing falls back to Python: a failure is this command's refusal.
    try {
      return release();
    } catch (error) {
      return handled(1, [(error as NodeJS.ErrnoException).code === undefined ? CHANGED : RESTORE]);
    }
  });
}
