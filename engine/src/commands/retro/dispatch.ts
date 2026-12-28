// `retro-check --dispatch` on a plain host (no retro settings or repo policy). Decides once before
// the first write, where the rest defers, and again under the lock.
import { dirname, join, resolve } from "node:path";

import { flagText, parseFlags, type Spec } from "../../commands-retro/argv.ts";
import { deferNow, guarded, handled } from "../../commands-retro/types.ts";
import type { RetroCommandResult, RetroEnv } from "../../commands-retro/types.ts";
import { ledgerAt, sealParts, stampOf } from "../ledger/common.ts";
import { failureAssets } from "../ledger/log-assets.ts";
import { appendLocked, hostLine, prepareLedgerDir } from "../ledger/store.ts";
import { holdingLockDb } from "../shared/lock-db.ts";
import { hasSteeringEnv, requirePlainAssets, requirePlainPolicy } from "./deferred-guards.ts";
import { PLAIN_REPO, resolveAssets } from "./deferred.ts";
import { decide, sealedLine, type Ask } from "./dispatch-decide.ts";

const SPEC: Spec = {
  command: "retro-check",
  usageTail: " (scale: --full --help)",
  valued: { "--repo": null, "--dispatch": null, "--claim": null, "--now": null },
  switches: [],
  required: ["--repo"],
};

export function runDispatch(argv: readonly string[], env: RetroEnv): RetroCommandResult {
  return guarded(() => {
    const flags = parseFlags(SPEC, argv);
    const repo = flagText(flags, "--repo") ?? "";
    if (!PLAIN_REPO.test(repo)) deferNow("repository name needs normalising");
    const ref = flagText(flags, "--dispatch") ?? deferNow("not a dispatch");
    const ask: Ask = { repo, ref, claim: flagText(flags, "--claim") };
    const vars = env.env ?? {};
    if (hasSteeringEnv(vars)) deferNow("steering variable");
    if (vars.TZ !== process.env.TZ) deferNow("TZ differs");
    const assetsPath = resolveAssets(env);
    requirePlainAssets(assetsPath, repo);
    requirePlainPolicy(resolve(env.cwd), vars);
    const assets = failureAssets(env.cwd, env.assetsPath, vars, undefined);
    const skillVersion = env.skillVersion ?? deferNow("skill version unknown");
    const writer = { ...env, env: vars, skillVersion };
    const target = ledgerAt(assets, join(dirname(assetsPath), "ledger.jsonl"));
    const seal = sealParts(writer);
    const host = { ledger: target.real, assets: assets.text, aliases: assets.aliases };
    decide(host, ask, stampOf(flags, writer));
    try {
      prepareLedgerDir(host.ledger);
      return holdingLockDb(host.ledger + ".retro.lock.sqlite", () => {
        // A waiter must see reservations written while it waited for the lock.
        const { lines, row } = decide(host, ask, stampOf(flags, writer));
        if (row !== undefined) {
          const line = hostLine(vars, (id) => sealedLine(row, id, seal));
          appendLocked(host.ledger, true, () => line, target.check, target.rotateAt);
        }
        return handled(0, lines);
      });
    } catch {
      // Past the first write nothing may fall back to Python.
      return handled(1, ["action: restore access to the retro ledger and rerun retro-check"]);
    }
  });
}
