// What one `retro-check` report call asks for: its flags, the host's settings and its ledger.
import { statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

import { flagText, parseFlags, type Spec } from "../../commands-retro/argv.ts";
import { deferNow, refuse, type RetroEnv } from "../../commands-retro/types.ts";
import { auditTime } from "../ledger/audit.ts";
import { ledgerBeside } from "../ledger/common.ts";
import { logAssets, type LogAssets } from "../ledger/log-assets.ts";
import { repoOf } from "../ledger/log-repo.ts";
import { orElse } from "../shared/sandbox.ts";
import { reportConfig, requirePlainRetro, type ReportConfig } from "./report-settings.ts";

const RETRO_REPORT: Spec = {
  command: "retro-check",
  usageTail: " (scale: --full --help)",
  valued: { "--repo": null, "--repo-dir": null, "--now": null },
  switches: ["--full"],
  required: ["--repo"],
};

type Asked = { repo: string; now: Date; full: boolean; ledger: string; plansDir: string };
export type Request = Asked & { assets: LogAssets; config: ReportConfig };

/** An existing `--repo-dir`, which Python checks before anything else of the checkout. */
function directory(cwd: string, given: string): string {
  if (given.startsWith("~") || given.split("/").includes(".."))
    deferNow("checkout path needs Python");
  const path = resolve(cwd, given);
  // `os.path.isdir`: a path that cannot be looked up is no folder.
  if (!orElse(() => statSync(path).isDirectory(), false))
    refuse("pass an existing checkout with --repo-dir");
  return path;
}

export function readRequest(
  argv: readonly string[],
  { cwd, assetsPath, env = {} }: RetroEnv,
): Request {
  const flags = parseFlags(RETRO_REPORT, argv);
  // Days are counted in this process's zone, so the caller's `TZ` must match it.
  if (env.TZ !== process.env.TZ) deferNow("TZ differs from process TZ");
  const now = auditTime(flagText(flags, "--now") ?? "");
  const assets = logAssets(cwd, assetsPath, env, true);
  const repo = repoOf(flagText(flags, "--repo") ?? "", { cwd, env }, assets.repoKey);
  requirePlainRetro(assets);
  const given = flagText(flags, "--repo-dir");
  const where = { cwd: given === undefined ? cwd : directory(cwd, given), env };
  const config = reportConfig(where, assets, repo, given !== undefined);
  const ledger = ledgerBeside(assets, false).real;
  const plansDir = join(dirname(assets.path), "plans");
  return { repo, now, full: flags.has("--full"), ledger, plansDir, assets, config };
}
