import { resolve } from "node:path";

import { openPlans } from "../../host/plans.ts";
import { deferNow, handled, type SelectionResult } from "../selection/types.ts";
import { lexical, parseArgs, pathFlag } from "./args.ts";
import { noAlerts } from "./board-alerts.ts";
import { planBoard } from "./board-view.ts";
import { requirePortedSections } from "./extras.ts";
import { healthNote } from "./health.ts";
import { refusal, requireRealHost } from "./refusals.ts";
import {
  absent,
  legacySnapshot,
  planFile,
  plansDir,
  plansEntries,
  requireQuietHost,
  safePath,
  type BoardEnv,
} from "./sandbox.ts";

const VALUED = ["--mine", "--plans-dir", "--publish", "--now", "--ack-version"];
const SWITCHES = ["--nudge", "--all", "--full"];
const PATHS = ["--plans-dir", "--publish"];
const CONVERSATIONS = ".conversations.tick.json";

/**
 * `orch.py board`: the argument refusals on any host, and the default, `--full` and `--plans-dir`
 * text reports (`planBoard`) where Python would add no section that is not ported (`extras.ts` for a
 * host with assets; one without assets or ledger has none). JSON, `--mine`, publishing, models and
 * reconciliation defer. A successful report adds one stderr note on the native engine install when
 * a health record exists.
 */
export function runBoardCommand(argv: readonly string[], env: BoardEnv): SelectionResult {
  const result = decide(argv, env);
  if (result.kind !== "handled" || result.exitCode !== 0) return result;
  return {
    kind: "handled",
    exitCode: result.exitCode,
    stdout: result.stdout,
    stderr: result.stderr + healthNote(env.env ?? process.env),
  };
}

function decide(argv: readonly string[], env: BoardEnv): SelectionResult {
  const parsed = parseArgs(argv, VALUED, SWITCHES, PATHS);
  if (parsed.positionals.length > 0) deferNow("positional needs argparse");
  const flag = pathFlag(parsed, "--plans-dir");
  const pdir = plansDir(env, flag);
  const real = !absent(resolve(env.cwd, env.assetsPath));
  const assets = real ? requireRealHost(env, parsed) : undefined;
  if (!real) requireQuietHost(env, pdir);
  const refused = refusal(parsed, flag, pdir);
  if (refused !== undefined) return refused;
  // Every section Python would add to the report is absent here, or this defers.
  const advisory = assets !== undefined ? requirePortedSections(env, parsed, assets) : undefined;
  if (assets !== undefined) noAlerts(pdir);
  if (parsed.flags.has("--ack-version")) deferNow("version acknowledgement needs Python");
  if (parsed.flags.has("--publish")) deferNow("board publish writes a file");
  const names = plansEntries(pdir);
  const summary = "board: 0 plan(s), 0 item(s), 0 need the owner";
  const note = advisory === undefined ? [] : ["note: " + advisory];
  if (names === undefined)
    return handled(0, [
      summary,
      ...note,
      `ok: no plans folder at ${safePath(env, pdir)}; pass --plans-dir`,
    ]);
  if (parsed.flags.has("--mine")) return deferNow("owner locks and version file need Python");
  if (lexical.test(flag ?? "")) return deferNow("path form needs Python");
  if (names.some((name) => planFile(name) || legacySnapshot(name) || name === CONVERSATIONS))
    return planBoard(
      env,
      parsed,
      pdir,
      names,
      assets?.board.folded,
      () => {
        const input = { cwd: env.cwd, assetsPath: env.assetsPath, env: env.env ?? process.env };
        return openPlans(input, assets, pdir).plans ?? [];
      },
      advisory,
    );
  return handled(0, [summary, ...note, "ok: 0 item(s) across 0 plan(s); none needs the owner"]);
}
