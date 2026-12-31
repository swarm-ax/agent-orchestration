import { flagText } from "../../commands-retro/argv.ts";
import {
  guarded,
  handled,
  refuse,
  type RetroCommandResult,
  type RetroEnv,
} from "../../commands-retro/types.ts";
import { holdingExistingLockDb } from "../shared/lock-db.ts";
import { parseUpstream, requestOf, upstreamEnv } from "./args.ts";
import { upstreamLedger } from "./quiet.ts";
import { decide, trackingRepoKey } from "./route.ts";

export function runUpstream(argv: readonly string[], input: RetroEnv): RetroCommandResult {
  return guarded(() => {
    const flags = parseUpstream(argv);
    const request = requestOf(flags);
    const env = upstreamEnv(flags, input);
    const ledger = upstreamLedger(env, request.repo, trackingRepoKey(request.upstream));
    if (flagText(flags, "--signature") !== undefined)
      refuse("use --dispatch ITEM with --signature");
    const wall = Date.now();
    return holdingExistingLockDb(ledger + ".retro.lock.sqlite", () => {
      const outcome = decide(ledger, request, env.env ?? {}, wall);
      return handled(outcome.code, outcome.lines);
    });
  });
}
