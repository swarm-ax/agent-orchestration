import { dirname } from "node:path";

import { flagText, parseFlags, type Spec } from "../../commands-retro/argv.ts";
import {
  deferNow,
  handled,
  type RetroCommandResult,
  type RetroEnv,
} from "../../commands-retro/types.ts";
import { stampOf } from "../ledger/common.ts";
import { requireCleanArchives } from "./deferred.ts";
import { active, snapshot } from "./dispatch-decide.ts";
import { prepareRetroWrite, withRetroLock } from "./dispatch.ts";
import { dispatchIdentity, dispatchRef, get, parseRows, readLedger, type Row } from "./ledger.ts";
import { locate } from "./locate.ts";
import { isIllegalTransition, updated } from "./reservations.ts";

const DISPATCH_EVENTS = new Set(["dispatch", "dispatch-exempt", "dispatch-hold"]);
const RESTORE = "action: restore access to the retro ledger and rerun retro-check";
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
  repo: string,
  ref: string,
  claim: string | undefined,
  signature: string | undefined,
  now: number,
): Row | undefined {
  const events = rows.filter(
    (row) =>
      get(row, "repo") === repo &&
      typeof get(row, "event") === "string" &&
      DISPATCH_EVENTS.has(String(get(row, "event"))) &&
      typeof get(row, "ref") === "string",
  );
  const latest = snapshot(events, now);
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
  const dir = dirname(ledger);
  const archivesBefore = requireCleanArchives(dir, DISPATCH_EVENTS);
  const ref = dispatchRef(dispatch);
  const claim = flagText(flags, "--claim");
  const signature = flagText(flags, "--signature");
  const before = readLedger(ledger);
  if (before === undefined) deferNow("ledger absent");
  const clock0 = nowFromFlags(flags, at.env);
  const prior = findReleaseMatch(parseRows(before), repo, ref, claim, signature, clock0.now);
  // Validate the writer before creating the lock. Only a newly arrived reservation
  // can require a writer we did not already prepare.
  const prepared =
    prior?.reservation_state === "reserved" || prior?.reservation_state === "confirmed"
      ? prepareRetroWrite(at.env, ledger)
      : undefined;
  return withRetroLock(at.env, ledger, () => {
    const archivesAfter = requireCleanArchives(dir, DISPATCH_EVENTS);
    if (
      archivesAfter.length !== archivesBefore.length ||
      archivesAfter.some((name, i) => name !== archivesBefore[i])
    )
      deferNow("ledger rotated under lock");
    const after = readLedger(ledger);
    if (after === undefined) return handled(1, [RELEASE_MISSING]);
    const clock = nowFromFlags(flags, at.env);
    const match = findReleaseMatch(parseRows(after), repo, ref, claim, signature, clock.now);
    if (match === undefined) return handled(1, [RELEASE_MISSING]);
    const result = updated(match, "release", clock.ts);
    if (isIllegalTransition(result))
      return handled(0, [`ok: dispatch reservation for ${ref} already expired`]);
    if (match.reservation_state === "released")
      return handled(0, [`ok: released dispatch reservation for ${ref}`]);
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
  });
}
