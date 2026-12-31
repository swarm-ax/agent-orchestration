// The append of a `log` attempt: a managed phase ref writes each (event, repo, ref, role) once.
import { pythonRegex } from "../../parity/regex.ts";
import { deferNow, finish, handled, type CommandResult } from "../shared/result.ts";
import { alreadyLogged } from "./attempt.ts";
import {
  SKIP_NOTE,
  unlocatedNow,
  writeOnce,
  writeWithHost,
  type LedgerMutationEnv,
  type Target,
} from "./common.ts";
import { text, type Flags } from "./log-text.ts";

/** The generated ref of an orchestrator phase, one selection and one closure. */
const MANAGED = pythonRegex(String.raw`^orch-[0-9a-f]{24}\Z`);

type Keys = { event: string; repo: string; ref: string; role: string };

export type StageCompletion = (
  target: Target,
  row: (host: string) => string,
  check: () => boolean,
) => boolean;

export function writeAttempt(
  target: Target,
  env: LedgerMutationEnv,
  keys: Keys,
  row: (host: string) => string,
  notes: readonly string[],
  flags: Flags,
  handback?: () => boolean,
  retry?: string,
  stage?: StageCompletion,
): CommandResult {
  const { event, repo, ref, role } = keys;
  if (unlocatedNow(flags, env.env)) {
    if (handback !== undefined && retry === undefined)
      deferNow("handback without a ledger location");
    return handled(0, [SKIP_NOTE, `ok: skipped ${event} write`]);
  }
  const managed = role === "orchestrator" && MANAGED.test(ref);
  if (handback !== undefined) {
    const failure = retry === undefined ? undefined : () => finish(handled(1, [retry]));
    const appended = stage
      ? stage(target, row, handback)
      : writeOnce(target, row, env, handback, failure);
    if (!appended)
      return handled(0, [
        retry === undefined
          ? "action: this handback is already logged; use a new --run-id for a different turn before rerunning escalate"
          : `advisory: handback ${text(flags, "--run-id")} is already logged for ${ref}`,
      ]);
  } else if (!managed) writeWithHost(target, row, env);
  else if (!writeOnce(target, row, env, () => alreadyLogged(target.real, keys)))
    return handled(0, [`ok: ${event} already logged for ${ref} (${role})`]);
  const logged = `logged ${event} (${repo}) -> ${text(flags, "--ledger") || target.ledger}`;
  return handled(0, [...notes, logged]);
}

/** A managed phase starts a conversation unless told otherwise. */
export const surfaceDefault = (event: string, role: string, ref: string): string =>
  event === "select" && role === "orchestrator" && MANAGED.test(ref) ? "conversation" : "subagent";
