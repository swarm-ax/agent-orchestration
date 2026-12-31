import { flagText, literalRepo, parseFlags, type Spec } from "../../commands-retro/argv.ts";
import { deferNow, type RetroCommandResult, type RetroEnv } from "../../commands-retro/types.ts";
import { stampOf } from "../ledger/common.ts";
import { active, snapshot } from "./dispatch-decide.ts";
import { prepareRetroWrite } from "./dispatch.ts";
import { dispatchIdentity, dispatchRef, type Row } from "./ledger.ts";
import { locate } from "./locate.ts";
import { underReleaseLock, type ReleaseDecision } from "./release-lock.ts";
import { releaseRows } from "./release-rows.ts";
import { isIllegalTransition, updated } from "./reservations.ts";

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

function decideRelease(
  at: ReturnType<typeof locate>,
  flags: ReturnType<typeof parseFlags>,
  ref: string,
): ReleaseDecision {
  const { repo, ledger } = at;
  const claim = flagText(flags, "--claim");
  const signature = flagText(flags, "--signature");
  const { rows, inexact } = releaseRows(ledger, repo);
  const clock = nowFromFlags(flags, at.env);
  const row = findReleaseMatch(rows, ref, claim, signature, clock.now);
  if (row === undefined) return { code: 1, lines: [RELEASE_MISSING] };
  const updatedRow = updated(row, "release", clock.ts);
  if (isIllegalTransition(updatedRow))
    return { code: 0, lines: [`ok: dispatch reservation for ${ref} already expired`] };
  const result = { code: 0, lines: [`ok: released dispatch reservation for ${ref}`] };
  if (row.reservation_state === "released") return result;
  if (inexact.has(row)) deferNow("reservation row needs Python json");
  const write = prepareRetroWrite(at.env, ledger);
  const entry =
    Object.hasOwn(updatedRow, "ref_identity") ||
    updatedRow.component === "skill:agent-orchestration"
      ? updatedRow
      : { ...updatedRow, ref_identity: dispatchIdentity(repo, ref) };
  return { ...result, write: () => write(entry) };
}

export function runReleaseDispatch(argv: readonly string[], env: RetroEnv): RetroCommandResult {
  const flags = parseFlags(RELEASE_SPEC, argv, literalRepo);
  const dispatch = flagText(flags, "--dispatch");
  if (dispatch === undefined || !flags.has("--release")) deferNow("not a dispatch release");
  const at = locate(flags, env);
  const ref = dispatchRef(dispatch);
  return underReleaseLock(at.ledger, () => decideRelease(at, flags, ref));
}
