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
import { decide, rowLine, type Ask } from "./dispatch-decide.ts";

const SPEC: Spec = {
  command: "retro-check",
  usageTail: " (scale: --full --help)",
  valued: { "--repo": null, "--dispatch": null, "--claim": null, "--now": null },
  switches: [],
  required: ["--repo"],
};

/** Python ranks under the active harness's preferences; this port reads only the shared ones. */
function requireUnscopedRanking(assets: ReturnType<typeof failureAssets>["assets"]): void {
  const harnesses = assets.get("harnesses");
  if (!(harnesses instanceof Map)) return;
  harnesses.forEach((scope) => {
    const own = scope instanceof Map ? scope.get("preferences") : undefined;
    if (own instanceof Map && (own.has("priority") || own.has("backlog")))
      deferNow("harness ranking preferences need Python");
  });
}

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
    // Python opens the name as given, so a `..` follows the link before it.
    if (env.assetsPath.split("/").includes("..")) deferNow("assets path needs Python");
    const assetsPath = resolveAssets(env);
    requirePlainAssets(assetsPath, repo);
    requirePlainPolicy(resolve(env.cwd), vars);
    const assets = failureAssets(env.cwd, env.assetsPath, vars, undefined);
    requireUnscopedRanking(assets.assets);
    const skillVersion = env.skillVersion ?? deferNow("skill version unknown");
    const writer = { ...env, env: vars, skillVersion };
    const target = ledgerAt(assets, join(dirname(assetsPath), "ledger.jsonl"));
    const seal = sealParts(writer);
    const host = { ledger: target.real, assets: assets.text, aliases: assets.aliases };
    decide(host, ask, stampOf(flags, writer));
    prepareLedgerDir(host.ledger);
    return holdingLockDb(host.ledger + ".retro.lock.sqlite", () => {
      // A waiter must see what was written while it waited; nothing is yet, so it may still defer.
      const { lines, row } = decide(host, ask, stampOf(flags, writer));
      if (row === undefined) return handled(0, lines);
      try {
        const sealed = { idempotency_key: seal.key, skill_version: seal.version };
        const line = hostLine(vars, (id) => rowLine({ ...row, host_id: id, ...sealed }));
        appendLocked(host.ledger, true, () => line, target.check, target.rotateAt);
      } catch {
        // Past the first write nothing may fall back to Python.
        return handled(1, ["action: restore access to the retro ledger and rerun retro-check"]);
      }
      return handled(0, lines);
    });
  });
}
