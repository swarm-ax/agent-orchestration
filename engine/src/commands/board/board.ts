import { resolve } from "node:path";

import { openPlans } from "../../host/plans.ts";
import { deferNow, handled, type SelectionResult } from "../selection/types.ts";
import { lexical, parseArgs, pathFlag } from "./args.ts";
import { boardPage, boardPageLanguage, emptyPage } from "./board-json.ts";
import { planBoard } from "./board-view.ts";
import {
  boardBacklog,
  boardFlow,
  boardProposal,
  noAlerts,
  requirePortedSections,
} from "./extras.ts";
import { boardChildHealth, healthNote } from "./health.ts";
import { checkJsonArgs, refusal, requireRealHost } from "./refusals.ts";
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

const VALUED = ["--mine", "--plans-dir", "--publish", "--now", "--ack-version", "--assets"];
const SWITCHES = ["--nudge", "--all", "--full", "--json", "--exceptions"];
const PATHS = ["--plans-dir", "--publish", "--assets"];
const CONVERSATIONS = ".conversations.tick.json";

/**
 * `orch.py board`: the argument refusals on any host, and the default, `--full`, `--mine`,
 * `--ack-version` and `--plans-dir` text reports (`planBoard`) where Python would add no section
 * that is not ported (`extras.ts` for a host with assets; one without assets or ledger has none).
 * Default JSON pages share the plan projection. A successful text report adds one stderr note on
 * the native engine install when a health record exists.
 */
export function runBoardCommand(argv: readonly string[], env: BoardEnv): SelectionResult {
  const result = decide(argv, env);
  if (result.kind !== "handled" || result.exitCode !== 0 || argv.includes("--json")) return result;
  return {
    kind: "handled",
    exitCode: result.exitCode,
    stdout: result.stdout,
    stderr: result.stderr + healthNote(env.env ?? process.env),
  };
}

function ownerOpts(
  parsed: ReturnType<typeof parseArgs>,
  extras?: ReturnType<typeof requirePortedSections>,
) {
  const mine = parsed.flags.get("--mine");
  if (typeof mine !== "string") return undefined;
  const ack = parsed.flags.get("--ack-version");
  return {
    mine,
    ackVersion: typeof ack === "string" && ack !== "" ? ack : undefined,
    reminderHours: extras?.reminderHours ?? 24,
    priorityEnabled: extras?.priorityEnabled ?? true,
  };
}

function boardRequest(argv: readonly string[], defaultEnv: BoardEnv) {
  const parsed = parseArgs(argv, VALUED, SWITCHES, PATHS);
  if (parsed.positionals.length > 0) deferNow("positional needs argparse");
  const json = parsed.flags.has("--json");
  if (json) checkJsonArgs(parsed, defaultEnv.env ?? process.env);
  else if (parsed.flags.has("--exceptions") || parsed.flags.has("--assets"))
    deferNow("flag needs argparse");
  const assetsFlag = pathFlag(parsed, "--assets");
  if (lexical.test(assetsFlag ?? "")) deferNow("path form needs Python");
  const env = assetsFlag === undefined ? defaultEnv : { ...defaultEnv, assetsPath: assetsFlag };
  return { parsed, env };
}

function decide(argv: readonly string[], defaultEnv: BoardEnv): SelectionResult {
  const { parsed, env } = boardRequest(argv, defaultEnv);
  const flag = pathFlag(parsed, "--plans-dir");
  const pdir = plansDir(env, flag);
  const real = !absent(resolve(env.cwd, env.assetsPath));
  const assets = real ? requireRealHost(env, parsed) : undefined;
  if (!real) requireQuietHost(env, pdir);
  const refused = refusal(parsed, flag, pdir);
  if (refused !== undefined) {
    if (parsed.flags.has("--json")) deferNow("board JSON refusals need Python");
    return refused;
  }
  // Every section Python would add to the report is absent here, or this defers.
  const extras = assets !== undefined ? requirePortedSections(env, parsed, assets) : undefined;
  if (assets !== undefined) noAlerts(pdir);
  if (parsed.flags.has("--publish")) deferNow("board publish writes a file");
  return showBoard(env, parsed, flag, pdir, assets, extras);
}

function showBoard(
  env: BoardEnv,
  parsed: ReturnType<typeof parseArgs>,
  flag: string | undefined,
  pdir: string,
  assets: ReturnType<typeof requireRealHost> | undefined,
  extras: ReturnType<typeof requirePortedSections> | undefined,
): SelectionResult {
  const advisory = extras?.advisory;
  const language = parsed.flags.has("--json") ? boardPageLanguage(env, assets) : undefined;
  const ranking = {
    rank: boardBacklog(env, parsed, assets !== undefined),
    proposal: boardProposal,
  };
  const names = plansEntries(pdir);
  if (names === undefined)
    return emptyBoard(env, parsed, pdir, language, advisory, false, extras, ranking);
  if (lexical.test(flag ?? "")) return deferNow("path form needs Python");
  const owner = ownerOpts(parsed, extras);
  const hasPlans = names.some(
    (name) => planFile(name) || legacySnapshot(name) || name === CONVERSATIONS,
  );
  if (!hasPlans && owner === undefined)
    return emptyBoard(env, parsed, pdir, language, advisory, true, extras, ranking);
  if (assets === undefined && hasPlans) noAlerts(pdir);
  return planBoard(
    env,
    parsed,
    pdir,
    names,
    assets?.board.folded,
    () => {
      if (!hasPlans) return [];
      const input = { cwd: env.cwd, assetsPath: env.assetsPath, env: env.env ?? process.env };
      return (
        openPlans(input, assets, pdir, language === undefined ? "board" : "board-json").plans ?? []
      );
    },
    advisory,
    owner,
    owner && boardChildHealth(env, assets, owner.mine, parsed.flags.has("--full")),
    language === undefined
      ? undefined
      : (projection) => boardPage(env, parsed, pdir, language, projection),
    boardFlow(env, assets),
    ranking,
  );
}

function emptyBoard(
  env: BoardEnv,
  parsed: ReturnType<typeof parseArgs>,
  pdir: string,
  language: string | undefined,
  advisory: string | undefined,
  exists: boolean,
  extras: ReturnType<typeof requirePortedSections> | undefined,
  ranking: { rank: ReturnType<typeof boardBacklog>; proposal: typeof boardProposal },
): SelectionResult {
  const ranked =
    extras === undefined
      ? { lines: [], notes: [], proposal: null }
      : ranking.rank([], extras.nowIso);
  const proposed = ranking.proposal(ranked.proposal, [], parsed.flags.has("--full"));
  const verdict =
    proposed !== ""
      ? "action: " + proposed
      : exists
        ? "ok: 0 item(s) across 0 plan(s); none needs the owner"
        : `ok: no plans folder at ${safePath(env, pdir)}; pass --plans-dir`;
  if (language !== undefined)
    return emptyPage(env, parsed, pdir, language, advisory, exists, ranked.lines, verdict);
  return handled(0, [
    "board: 0 plan(s), 0 item(s), 0 need the owner",
    ...ranked.lines,
    ...ranked.notes.map((note) => "note: " + note),
    ...(advisory === undefined ? [] : ["note: " + advisory]),
    verdict,
  ]);
}
