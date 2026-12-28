/**
 * Assets, checkout, seal and command-line preparation for `handback-intake.ts`.
 */
import { dirname, join, resolve } from "node:path";

import { localStamp } from "../commands/ledger/clock.ts";
import { ledgerBeside, sealParts, type Target } from "../commands/ledger/common.ts";
import { logAssets, type LogAssets } from "../commands/ledger/log-assets.ts";
import { logCheckoutRepo, toplevel } from "../commands/ledger/log-repo.ts";
import { preference, type YamlMap } from "../core/entry.ts";
import { pythonRegex } from "../parity/regex.ts";
import { checkStore } from "../receipt-archive.ts";
import { climbs } from "./sandbox.ts";
import { deferNow, type LedgerEnv } from "./types.ts";

export { localStamp, preference };

/** What `shlex.join` leaves unquoted, so a corrective command shows the value as typed. */
const unquoted = pythonRegex(String.raw`^[A-Za-z0-9_@%+=:,./-]+\Z`);
const ascii = pythonRegex(String.raw`^[\x00-\x7f]*\Z`);

/** Python's `shlex.quote` for ASCII command arguments; non-ASCII defers. */
export function shlexQuote(part: string): string {
  if (!ascii.test(part)) deferNow("the corrective command needs shell quoting");
  return part === "" ? "''" : unquoted.test(part) ? part : `'${part.replaceAll("'", "'\"'\"'")}'`;
}

/**
 * `resolve_index`: under an engine other than Python, the PR lookup before an intake builds the
 * ledger projection and takes its locks, which this engine does not write.
 */
function guardProjection(
  assets: YamlMap,
  vars: Readonly<Record<string, string | undefined>>,
): void {
  if (vars.AO_LEDGER_INDEX === "0" || preference(assets, "ledger.index") === false) return;
  const exported = vars.AO_ENGINE === "" ? undefined : vars.AO_ENGINE;
  const pins = [preference(assets, "runtime.engine"), exported].filter((pin) => pin !== undefined);
  if (pins.length > 0 && !pins.includes("python"))
    deferNow("receipt intake may update the ledger projection");
}

function guardHandbackOverlay(assets: YamlMap): void {
  const harnesses = assets.get("harnesses");
  if (!(harnesses instanceof Map)) return;
  for (const scope of harnesses.values()) {
    const prefs = scope instanceof Map ? scope.get("preferences") : undefined;
    if (prefs instanceof Map && prefs.has("handback"))
      deferNow("handback harness preferences need Python");
  }
}

/** Refuses, while nothing is written, an archive `intakeReceipt` could not store into. */
export function requireStorable(directory: string, blobs: readonly Buffer[]): void {
  try {
    checkStore(directory, blobs);
  } catch {
    deferNow("receipt archive needs Python");
  }
}

export function prepareIntakeContext(
  env: LedgerEnv,
  vars: Readonly<Record<string, string | undefined>>,
): { assets: LogAssets; root: string; repo: string; ledger: string } {
  if (env.assetsPath.startsWith("~") || climbs(env.assetsPath) || env.assetsPath.endsWith("/"))
    deferNow("assets path needs Python");
  const assets = logAssets(env.cwd, env.assetsPath, vars, true);
  guardHandbackOverlay(assets.assets);
  guardProjection(assets.assets, vars);
  if (preference(assets.assets, "handback.auto_classify") === false)
    deferNow("handback.auto_classify is disabled");
  const root = toplevel({ cwd: env.cwd, env: vars }) ?? env.cwd;
  const repo = logCheckoutRepo({ cwd: root, env: vars }, assets.repoKey);
  if (repo === undefined) deferNow("checkout repository is unknown");
  const ledger = join(dirname(resolve(env.cwd, env.assetsPath)), "ledger.jsonl");
  return { assets, root, repo, ledger };
}

export function prepareSeal(
  env: LedgerEnv,
  vars: Readonly<Record<string, string | undefined>>,
  skillVersion: string,
  assets: LogAssets,
): { target: Target; seal: { key: string; version: string } } {
  return {
    target: ledgerBeside(assets, false),
    seal: sealParts({ ...env, env: vars, skillVersion }),
  };
}
