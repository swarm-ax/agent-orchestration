// #617 B7a P4c: Node round helpers, strict clock, evidence_store probe, and pre-write Defer guards.
import { accessSync, constants, existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

import { parseAssets, preference } from "../../core/entry.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { flagStamp, localStamp } from "../ledger/clock.ts";
import { skillVersion } from "../ops/usage-store.ts";
import { deferralReason } from "../shared/result.ts";
import type { Row } from "./projection.ts";
import { Defer, isAscii } from "./report-text.ts";
import type { RoundAssets } from "./round-inputs.ts";

export { stampToNow } from "../ledger/clock.ts";

export { isTelemetry } from "./refs.ts";

export {
  implementationReceipts,
  nodeTailHooks,
  reviewAuthorRuns,
  validateReviewEvidence,
} from "./turn-hooks.ts";
export { Defer, deferralReason, preference };
export type { RoundAssets, Row };
export type Env = Readonly<Record<string, string | undefined>>;
export type Print = (line: string) => void;
export const SPACES = pythonRegex(String.raw`\s+`);
export const CTRL = pythonRegex(String.raw`[\x00-\x1f\x7f-\x9f]`);
export const isStr = (v: unknown): v is string => typeof v === "string" && v !== "";
export const named = (v: unknown): string | undefined => (isStr(v) ? v : undefined);
export const defer = (why: string): never => {
  throw new Defer(why);
};
export function checkInlineAvailable(raw: string): void {
  if (raw.startsWith("@")) defer("--available file expansion");
  if (!isAscii(raw)) defer("non-ASCII --available");
}

export const isSet = (v: unknown): boolean =>
  Array.isArray(v) ? v.length > 0 : v !== undefined && v !== null && v !== false && v !== "";
export const wrapDefer = <T>(work: () => T): T => {
  try {
    return work();
  } catch (e) {
    const why = e instanceof Defer ? undefined : deferralReason(e);
    if (why !== undefined) throw new Defer(why);
    throw e;
  }
};
export const installedVersion = (): string => {
  try {
    return wrapDefer(skillVersion);
  } catch {
    return defer("the installed version needs Python");
  }
};
export const nowIso = (v: unknown): string =>
  !isSet(v)
    ? wrapDefer(() => localStamp(new Date()))
    : typeof v === "string"
      ? wrapDefer(() => flagStamp(v))
      : defer("--now is not a string");
export const reportStorePossible = (assets: RoundAssets, env: Env): boolean => {
  const cfg = preference(assets.map, "evidence_store");
  if (cfg instanceof Map && typeof cfg.get("enabled") === "boolean")
    return cfg.get("enabled") as boolean;
  if (cfg !== undefined && cfg !== null && !(cfg instanceof Map)) return true;
  const raw = cfg instanceof Map ? cfg.get("command") : "swarmready";
  const cmd = typeof raw === "string" ? raw.trim().split(SPACES)[0] : "swarmready";
  return (
    !isSet(cmd) ||
    (env.PATH ?? "").split(":").some((d) => {
      try {
        const f = join(d, cmd as string);
        return d !== "" && (accessSync(f, constants.X_OK), statSync(f).isFile());
      } catch {
        return false;
      }
    })
  );
};
const DEFER = "adjudicate,dirty,forge_state,cap,close_and_redesign,brief,text_only".split(",");
/** An empty key is still a key, which Python refuses. */
export const deferKey = (a: Row): void => {
  if (a.idempotency_key !== undefined) defer("idempotency_key is not ported");
};
export const deferUnsupportedFlags = (a: Row): void => {
  deferKey(a);
  for (const k of DEFER) if (isSet(a[k])) defer(`${k} is not ported`);
  if (a.merge_from !== undefined && a.merge_from !== null) defer("--merge-from is not ported");
  if (a.land === true) defer("--land is not ported");
  if (!isSet(a.self_review) && isSet(a.resolves)) defer("--resolves is not ported");
};
export const readAssetsFile = (path: string, trackDecimals = false): RoundAssets => {
  const text = existsSync(path) ? readFileSync(path, "utf8") : "";
  const loaded = parseAssets(text, path, undefined, trackDecimals);
  return loaded.ok ? { map: loaded.assets, text } : defer("assets could not be parsed");
};
export class Changed extends Defer {}
/** `run` over evidence read again after the lock: whatever it defers on means the inputs changed. */
export function rechecked<T>(run: () => T): T {
  try {
    return run();
  } catch (error) {
    if (deferralReason(error) !== undefined) throw new Changed("review inputs changed");
    throw error;
  }
}
export type { Admission } from "./round-admission.ts";
export { localPlan, withoutPython } from "../shared/standalone.ts";
