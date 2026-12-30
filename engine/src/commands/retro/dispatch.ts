// `retro-check --dispatch` on a plain host: decides before the first write and again locked.
import { dirname, join, resolve } from "node:path";

import { flagText, parseFlags, type Spec } from "../../commands-retro/argv.ts";
import {
  deferNow,
  refuse,
  guarded,
  handled,
  type RetroCommandResult,
  type RetroEnv,
} from "../../commands-retro/types.ts";
import { ledgerAt, sealParts, stampOf } from "../ledger/common.ts";
import { failureAssets } from "../ledger/log-assets.ts";
import { appendLocked, hostLine, prepareLedgerDir } from "../ledger/store.ts";
import { holdingLockDb } from "../shared/lock-db.ts";
import {
  PLAIN_REPO,
  requireRetroEnv,
  resolveAssets,
  requirePlainAssets,
  requirePlainPolicy,
  validSignature,
} from "./deferred-guards.ts";
import { decide, rowLine, type Ask, type Clock } from "./dispatch-decide.ts";
import { checkRetroWriteLocks } from "./refusal.ts";

const SPEC: Spec = {
  command: "retro-check",
  usageTail: " (scale: --full --help)",
  valued: {
    "--repo": null,
    "--dispatch": null,
    "--claim": null,
    "--signature": null,
    "--now": null,
  },
  switches: [],
  required: ["--repo"],
};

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
    const ref =
      flagText(flags, "--dispatch") ??
      refuse("pass the reservation reference with --dispatch", "missing --dispatch");
    const ask: Ask = {
      repo,
      ref,
      claim: flagText(flags, "--claim"),
      signature: flagText(flags, "--signature"),
    };
    const vars = env.env ?? {};
    requireRetroEnv(vars);
    if (vars.TZ !== process.env.TZ)
      refuse(
        "match the engine time zone and rerun retro-check",
        "caller time zone differs from engine",
      );
    const assetsPath = resolveAssets(env);
    requirePlainAssets(assetsPath, repo);
    requirePlainPolicy(resolve(env.cwd), vars);
    const assets = failureAssets(env.cwd, env.assetsPath, vars, undefined);
    requireUnscopedRanking(assets.assets);
    const skillVersion =
      env.skillVersion ??
      refuse("restore the installed skill version and rerun retro-check", "skill version unknown");
    const writer = { ...env, env: vars, skillVersion };
    const target = ledgerAt(assets, join(dirname(assetsPath), "ledger.jsonl"));
    const seal = sealParts(writer);
    if (ask.signature !== undefined && !validSignature(ask.signature))
      return handled(1, [
        "action: correct --issue-body or --signature and rerun retro-check --dispatch (pass a valid kind:source:reason with --signature)",
      ]);
    const host = { ledger: target.real, assets: assets.text, aliases: assets.aliases };
    const clock = (): Clock => {
      const wall = Date.now();
      const ts = stampOf(flags, { ...writer, now: () => new Date(wall) });
      return { ts, now: flags.has("--now") ? Date.parse(ts) : wall };
    };
    checkRetroWriteLocks(host.ledger);
    decide(host, ask, clock());
    prepareLedgerDir(host.ledger);
    return holdingLockDb(host.ledger + ".retro.lock.sqlite", () => {
      // A waiter must see what was written while it waited; nothing is yet, so it may still defer.
      const { lines, row } = decide(host, ask, clock());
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

export function prepareRetroWrite(
  env: RetroEnv,
  ledger: string,
): (row: Readonly<Record<string, unknown>>) => void {
  const vars = env.env ?? {};
  const skillVersion =
    env.skillVersion ??
    refuse("restore the installed skill version and rerun retro-check", "skill version unknown");
  const assets = failureAssets(env.cwd, env.assetsPath, vars, undefined);
  const target = ledgerAt(assets, ledger);
  const seal = sealParts({ ...env, env: vars, skillVersion });
  return (row) => {
    const sealed = { idempotency_key: seal.key, skill_version: seal.version };
    const line = hostLine(vars, (id) => rowLine({ ...row, host_id: id, ...sealed }));
    appendLocked(target.real, true, () => line, target.check, target.rotateAt);
  };
}

export function withRetroLock<T>(
  env: RetroEnv,
  ledger: string,
  fn: (write: (row: Readonly<Record<string, unknown>>) => void) => T,
): T {
  checkRetroWriteLocks(ledger);
  prepareLedgerDir(ledger);
  return holdingLockDb(ledger + ".retro.lock.sqlite", () =>
    fn((row) => prepareRetroWrite(env, ledger)(row)),
  );
}
