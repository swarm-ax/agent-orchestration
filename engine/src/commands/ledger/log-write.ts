// The append of a `log` attempt: a managed phase ref writes each (event, repo, ref, role) once.
import { pythonRegex } from "../../parity/regex.ts";
import { handled, type CommandResult } from "../shared/result.ts";
import { alreadyLogged } from "./attempt.ts";
import { writeOnce, writeWithHost, type LedgerMutationEnv, type Target } from "./common.ts";
import { text, type Flags } from "./log-text.ts";

/** The generated ref of an orchestrator phase, one selection and one closure. */
const MANAGED = pythonRegex(String.raw`^orch-[0-9a-f]{24}\Z`);

type Keys = { event: string; repo: string; ref: string; role: string };

export function writeAttempt(
  target: Target,
  env: LedgerMutationEnv,
  keys: Keys,
  row: (host: string) => string,
  notes: readonly string[],
  flags: Flags,
  handback?: () => boolean,
): CommandResult {
  const { event, repo, ref, role } = keys;
  const managed = role === "orchestrator" && MANAGED.test(ref);
  if (handback !== undefined) writeOnce(target, row, env, handback);
  else if (!managed) writeWithHost(target, row, env);
  else if (!writeOnce(target, row, env, () => alreadyLogged(target.real, keys)))
    return handled(0, [`ok: ${event} already logged for ${ref} (${role})`]);
  const logged = `logged ${event} (${repo}) -> ${text(flags, "--ledger") || target.ledger}`;
  return handled(0, [...notes, logged]);
}

/** A managed phase starts a conversation unless told otherwise. */
export const surfaceDefault = (event: string, role: string, ref: string): string =>
  event === "select" && role === "orchestrator" && MANAGED.test(ref) ? "conversation" : "subagent";
