import { resolve } from "node:path";

import { openPlans } from "../../host/plans.ts";
import { deferNow, deferralReason, handled, type SelectionResult } from "../selection/types.ts";
import { lexical, parseArgs, pathFlag } from "./args.ts";
import {
  boardJsonRefusal,
  boardPage,
  boardPageLanguage,
  checkJsonRawArgs,
  emptyPage,
  hasJsonOnlyFlag,
  preflightBoardItems,
  preflightBoardPage,
  withBoardJsonErrors,
} from "./board-json.ts";
import { planBoard } from "./board-view.ts";
import {
  boardBacklog,
  savingBacklog,
  boardFlow,
  boardNudges,
  clock,
  formatNudgeLines,
  makeBoardReconcile,
  NUDGE_STATE,
  nudgeCandidates,
  nudgeDay,
  nudgeDecisionPart,
  preflightBoardNudgeState,
  publishBoard,
  publishError,
  formatAlertLines,
  readAlerts,
  requirePortedSections,
  withProposal,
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
  stampOf,
  type BoardEnv,
  type BoardRun,
} from "./sandbox.ts";

const VALUED =
  "--mine --plans-dir --publish --now --ack-version --assets --forge-repo --limit --cursor --fields".split(
    " ",
  );
const SWITCHES = ["--nudge", "--all", "--full", "--json", "--exceptions", "--reconcile"];
const PATHS = ["--plans-dir", "--publish", "--assets"];
const PLAN_CHANGED = "a plan changed while the board was read";
const CONVERSATIONS = ".conversations.tick.json";

/**
 * `orch.py board`: the argument refusals on any host, and the default, `--full`, `--mine`,
 * `--ack-version` and `--plans-dir` text reports (`planBoard`) where Python would add no section
 * that is not ported (`extras.ts` for a host with assets; one without assets or ledger has none).
 * Default JSON pages share the plan projection. A successful report can add stderr notes
 * for observed queue notice holds and engine installation health.
 */
export function runBoardCommand(argv: readonly string[], env: BoardEnv): SelectionResult {
  const vars = env.env ?? process.env;
  // The router consumes this switch. It does not change the board's host inputs.
  const { AO_ALLOW_PYTHON, ...hostVars } = vars;
  const host = AO_ALLOW_PYTHON === "0" ? { ...env, env: hostVars } : env;
  const result = savingBacklog(host, (run) => withBoardJsonErrors(() => decideSettled(argv, run)));
  if (result.kind !== "handled" || result.exitCode !== 0) return result;
  return {
    kind: "handled",
    exitCode: result.exitCode,
    stdout: result.stdout,
    stderr: result.stderr + healthNote(vars, argv.includes("--json")),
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

function flagValue(parsed: ReturnType<typeof parseArgs>, flag: string): string | undefined {
  const value = parsed.flags.get(flag);
  return typeof value === "string" && value !== "" ? value : undefined;
}

const LAST_WINS = [...VALUED, ...SWITCHES];

function boardRequest(argv: readonly string[], defaultEnv: BoardRun) {
  const parsed = parseArgs(argv, VALUED, SWITCHES, PATHS, { lastWins: LAST_WINS });
  if (parsed.positionals.length > 0) deferNow("positional needs argparse");
  const json = parsed.flags.has("--json");
  if (json) {
    checkJsonRawArgs(argv);
  } else if (
    parsed.flags.has("--exceptions") ||
    parsed.flags.has("--assets") ||
    hasJsonOnlyFlag(parsed.flags)
  )
    deferNow("flag needs argparse");
  const assetsFlag = pathFlag(parsed, "--assets");
  if (lexical.test(assetsFlag ?? "")) deferNow("path form needs Python");
  const env = assetsFlag === undefined ? defaultEnv : { ...defaultEnv, assetsPath: assetsFlag };
  return { parsed, env };
}

function decideSettled(argv: readonly string[], env: BoardRun): SelectionResult {
  try {
    return decide(argv, env);
  } catch (error) {
    if (deferralReason(error) !== PLAN_CHANGED) throw error;
    return decide(argv, env);
  }
}

function decide(argv: readonly string[], defaultEnv: BoardRun): SelectionResult {
  const { parsed, env } = boardRequest(argv, defaultEnv);
  if (!parsed.flags.has("--json")) return boardReport(parsed, env);
  if (parsed.flags.has("--all")) {
    return boardJsonRefusal(handled(1, ["action: pass --models with --all"]), parsed.flags);
  }
  // Validate host inputs here and apply the remaining feature guards after argument refusals.
  const hostFlags = new Map(
    [...parsed.flags].filter(([name]) => name === "--now" || name === "--plans-dir"),
  );
  checkJsonArgs({ ...parsed, flags: hostFlags }, env.env ?? process.env);
  return boardJsonRefusal(boardReport(parsed, env), parsed.flags);
}

function boardReport(parsed: ReturnType<typeof parseArgs>, env: BoardRun): SelectionResult {
  const flag = pathFlag(parsed, "--plans-dir");
  const pdir = plansDir(env, flag);
  const assetsFile = resolve(env.cwd, env.assetsPath);
  const assetsSeen = stampOf(assetsFile);
  const real = !absent(assetsFile);
  const assets = real ? requireRealHost(env, parsed) : undefined;
  if (!real) requireQuietHost(env, pdir, parsed.flags.has("--reconcile"));
  const refused = refusal(parsed, flag, pdir);
  if (refused !== undefined) return refused;
  const extras =
    assets !== undefined
      ? { ...requirePortedSections(env, parsed, assets), assetsSeen }
      : undefined;
  if (parsed.flags.has("--reconcile") && parsed.flags.has("--mine"))
    deferNow("board reconcile with --mine needs Python");
  if (
    parsed.flags.has("--json") &&
    flagValue(parsed, "--ack-version") !== undefined &&
    parsed.flags.has("--nudge")
  )
    deferNow("board acknowledgement with --nudge needs Python");
  return showBoard(env, parsed, flag, pdir, assets, extras);
}

type Extras = (ReturnType<typeof requirePortedSections> & { assetsSeen: string }) | undefined;

const rankHook = (
  env: BoardRun,
  parsed: ReturnType<typeof parseArgs>,
  pdir: string,
  assets: ReturnType<typeof requireRealHost> | undefined,
  extras: Extras,
) =>
  boardBacklog(env, assets, {
    pdir,
    evidence: extras?.evidence === true,
    assetsSeen: extras?.assetsSeen ?? "",
    full: parsed.flags.has("--full"),
    mine: parsed.flags.has("--mine"),
    repo: flagValue(parsed, "--forge-repo"),
    reconciling: extras?.reconcilePreference === true || extras?.reconcileRanking === true,
    retry: {
      assets: flagValue(parsed, "--assets"),
      plansDir: flagValue(parsed, "--plans-dir"),
      now: flagValue(parsed, "--now"),
    },
    saves: env.saves,
  });

const nudgeHook = (extras: Extras) => ({
  timezone: extras?.nudgeTimezone ?? "UTC",
  usageLedgerEnabled: extras?.usageLedgerEnabled ?? false,
  nudgeDay,
  preflightBoardNudgeState,
  nudgeCandidates,
  boardNudges,
  nudgeDecisionPart,
  formatNudgeLines,
});

function makePublish(
  env: BoardEnv,
  parsed: ReturnType<typeof parseArgs>,
  publishTarget: string | undefined,
  pdir: string,
  language: string | undefined,
  notes: () => readonly string[],
) {
  if (publishTarget === undefined) return undefined;
  const assetsFlag = parsed.flags.get("--assets");
  return (
    projection: Parameters<typeof publishBoard>[5],
    beforeWrite?: Parameters<typeof publishBoard>[6],
    afterWrite?: Parameters<typeof publishBoard>[7],
  ) =>
    publishBoard(
      env,
      publishTarget,
      pdir,
      language ?? "en",
      typeof assetsFlag === "string" ? assetsFlag : undefined,
      projection,
      beforeWrite,
      afterWrite,
      notes(),
    );
}

function missingPlans(
  reconcile: boolean,
  hasForgeRepo: boolean,
  publishTarget: string | undefined,
  fallback: () => SelectionResult,
): SelectionResult {
  if (hasForgeRepo)
    return deferNow(
      reconcile
        ? "reconcile without plans folder needs Python"
        : "forge-scoped board without plans folder needs Python",
    );
  if (publishTarget !== undefined) return publishError(publishTarget);
  return fallback();
}

function structuredOutput(
  env: BoardEnv,
  parsed: ReturnType<typeof parseArgs>,
  pdir: string,
  language: string | undefined,
  publishTarget: string | undefined,
) {
  let notes: readonly string[] = [];
  const admit = (visible: boolean): void => {
    notes = preflightBoardPage(env, pdir, parsed.flags.get("--assets"), visible);
  };
  const write = makePublish(env, parsed, publishTarget, pdir, language, () => notes);
  if (!parsed.flags.has("--json") || language === undefined) return { publish: write, admit };
  let rendered: SelectionResult | undefined;
  const page = (projection: Parameters<typeof boardPage>[4]) =>
    boardPage(env, parsed, pdir, language, projection, notes);
  return {
    admit,
    page: (projection: Parameters<typeof boardPage>[4]) => rendered ?? page(projection),
    publish:
      write === undefined
        ? undefined
        : (
            projection: Parameters<typeof boardPage>[4],
            beforeWrite?: Parameters<typeof publishBoard>[6],
            afterWrite?: Parameters<typeof publishBoard>[7],
          ) => {
            // Cursor and budget refusals still follow publication, but suppress delivery.
            rendered = withBoardJsonErrors(() => page(projection));
            const delivered = rendered.kind === "handled" && rendered.exitCode === 0;
            return write(projection, beforeWrite, delivered ? afterWrite : undefined);
          },
  };
}

function donePrefix(assets: ReturnType<typeof requireRealHost> | undefined): string {
  return assets?.board.prefixes.done?.at(0) ?? "done";
}

function showBoard(
  env: BoardRun,
  parsed: ReturnType<typeof parseArgs>,
  flag: string | undefined,
  pdir: string,
  assets: ReturnType<typeof requireRealHost> | undefined,
  extras: Extras,
): SelectionResult {
  const advisory = extras?.advisory;
  const json = parsed.flags.has("--json");
  const publishTarget = pathFlag(parsed, "--publish");
  const structured = json || publishTarget !== undefined;
  const language = structured ? boardPageLanguage(assets) : undefined;
  const hasForgeRepo = flagValue(parsed, "--forge-repo") !== undefined;
  const names = plansEntries(pdir);
  const rank = rankHook(env, parsed, pdir, assets, extras);
  const preference = extras?.reconcilePreference === true;
  const reconciling = preference || parsed.flags.has("--reconcile");
  const empty = (exists: boolean) =>
    emptyBoard(env, parsed, pdir, language, advisory, exists, rank);
  if (names === undefined)
    return missingPlans(reconciling, hasForgeRepo, publishTarget, () => empty(false));
  if (lexical.test(flag ?? "")) return deferNow("path form needs Python");
  const owner = ownerOpts(parsed, extras);
  if (!hasBoardPlans(names) && owner === undefined && !hasForgeRepo && publishTarget === undefined)
    return empty(true);
  const output = structuredOutput(env, parsed, pdir, language, publishTarget);
  const read = boardPlansReader(
    env,
    names,
    pdir,
    assets,
    structured,
    owner?.mine,
    json && publishTarget === undefined,
    output.admit,
  );
  return planBoard(
    env,
    parsed,
    pdir,
    names,
    assets?.board.folded,
    read,
    advisory,
    owner,
    owner && boardChildHealth(env, assets, owner.mine, parsed.flags.has("--full")),
    output.page,
    boardFlow(env, assets, parsed.flags.get("--forge-repo")),
    rank,
    nudgeHook(extras),
    output.publish,
    { read: readAlerts, format: formatAlertLines },
    donePrefix(assets),
    reconciling
      ? {
          run: reconcileHook(
            env,
            parsed,
            pdir,
            assets,
            preference || extras?.reconcileRanking === true,
            rank,
          ),
          preference,
        }
      : undefined,
  );
}

function hasBoardPlans(names: readonly string[]): boolean {
  return names.some((name) => planFile(name) || legacySnapshot(name) || name === CONVERSATIONS);
}

function boardPlansReader(
  env: BoardEnv,
  names: readonly string[],
  pdir: string,
  assets: ReturnType<typeof requireRealHost> | undefined,
  structured: boolean,
  mine: string | undefined,
  pageOnly: boolean,
  admit: (visible: boolean) => void,
) {
  const input = { cwd: env.cwd, assetsPath: env.assetsPath, env: env.env ?? process.env };
  return () => {
    const plans = hasBoardPlans(names)
      ? (openPlans(input, assets, pdir, structured ? "board-json" : "board").plans ?? [])
      : [];
    if (structured) admit(preflightBoardItems(plans, pageOnly, mine));
    return plans;
  };
}

const reconcileHook = (
  env: BoardEnv,
  parsed: ReturnType<typeof parseArgs>,
  pdir: string,
  assets: ReturnType<typeof requireRealHost> | undefined,
  prepared: boolean,
  rank: ReturnType<typeof boardBacklog>,
) =>
  makeBoardReconcile(
    env,
    parsed.flags,
    !absent(resolve(pdir, NUDGE_STATE)),
    assets?.raw,
    assets?.board.folded,
    assets?.board.prefixes.pending?.[0] ?? "pending",
    prepared,
    rank,
  );

function emptyBoard(
  env: BoardEnv,
  parsed: ReturnType<typeof parseArgs>,
  pdir: string,
  language: string | undefined,
  advisory: string | undefined,
  exists: boolean,
  rank: ReturnType<typeof boardBacklog>,
): SelectionResult {
  const ranked = rank([], clock(parsed, env.env ?? process.env).stamp);
  const [proposed] = withProposal([], ranked.proposal, parsed.flags.has("--full"));
  const ok = exists
    ? "ok: 0 item(s) across 0 plan(s); none needs the owner"
    : `ok: no plans folder at ${safePath(env, pdir)}; pass --plans-dir`;
  const decision = proposed === undefined ? ok : "action: " + proposed;
  if (language !== undefined)
    return emptyPage(env, parsed, pdir, language, advisory, decision, ranked.lines);
  return handled(0, [
    "board: 0 plan(s), 0 item(s), 0 need the owner",
    ...ranked.lines,
    ...(advisory === undefined ? [] : ["note: " + advisory]),
    decision,
  ]);
}
