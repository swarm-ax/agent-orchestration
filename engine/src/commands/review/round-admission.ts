import { existsSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

import * as e1 from "./entry-e1.ts";
import { inputGit, reviewCountView } from "./node-cap-hooks.ts";
import * as io from "./node-round-adapters.ts";
import * as h from "./node-round-helpers.ts";
import * as po from "./plan-overlap.ts";
import * as ad from "./round-adapters.ts";
import {
  classify,
  matchesSpelling,
  numberedHistory,
  resolveRoundRef,
  sameShadow,
} from "./round-claim.ts";
import * as rs from "./round-scope.ts";

export { stripUrlCredentials, unresolvedRetry } from "./round-claim.ts";

type Git = ReturnType<typeof ad.checkoutGit>;
const ROUND_GIT = { mode: "refs", requireFullHistory: true, semanticConfig: true } as const;
type RoundRef = ReturnType<typeof classify>;

const decoder = () => new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
function load(journal: e1.ReadJournal, path: string, env: h.Env, named: unknown) {
  const file = journal.readFile(path);
  if (file.kind === "dangling") return h.defer("unreadable assets");
  const text = file.kind === "file" ? decoder().decode(file.bytes) : "";
  const parsed = ad.parseAssets(text, path, undefined, true);
  if (!parsed.ok) return h.defer("invalid assets");
  if (parsed.assets.has("harnesses")) h.defer("harness overlays");
  const map = ad.harnessAliases(parsed.assets, env, named);
  const transfers = ad.preference(map, "review.repo_transfers");
  if (transfers !== undefined && (!(transfers instanceof Map) || transfers.size !== 0))
    h.defer("repo_transfers needs Python");
  return { map, text };
}

function visitLines(lines: Parameters<io.PrepareReview>[0], visit: (row: ad.PyObject) => void) {
  for (const { segment, number: line, text } of lines) {
    if (text.startsWith("\ufeff")) ad.rejectMalformed(segment, line);
    if (ad.strip(text) === "") continue;
    const row = ad.historyRow(text, segment, line);
    if (!ad.isDict(row)) return h.defer("malformed review ledger");
    visit(row);
  }
}

function scan(
  path: string,
  env: h.Env,
  save: boolean,
  visit: (row: ad.PyObject) => void,
): () => boolean {
  const journal = e1.createReadJournal();
  const invalidates = (row: Readonly<Record<string, unknown>>) =>
    !e1.ALWAYS_IRRELEVANT_EVENTS.has(row.event as string);
  const captured = journal.scanLedger(
    path,
    (view) => {
      const before = e1.captureLedgerRevision(view.real);
      const read = io.readReviewLines(view, env, save);
      visitLines(read.lines, visit);
      return { real: view.real, before };
    },
    { onRacyLargeArchive: () => undefined },
  );
  if (!journal.verify({ invalidates })) h.defer("the ledger changed meanwhile");
  if (!save) return () => journal.verify({ invalidates });
  const { before, real } = captured;
  return () => e1.unaffectedTail(before, e1.captureLedgerRevision(real), real, invalidates);
}

function ledgerParent(path: string): string {
  const dir = dirname(path);
  try {
    return realpathSync.native(dir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT" || dir === path) throw error;
    return join(ledgerParent(dir), dir.slice(dirname(dir).length));
  }
}
function sameParent(path: string, parent: string): boolean {
  return ledgerParent(path) === parent;
}

const unported = () => h.defer("unported review history");
function outsideScope(row: ad.PyObject) {
  const event = row.get("event");
  if (event === "identity-correction") {
    if (typeof row.get("row_digest") === "string" && !h.withoutPython()) unported();
    return true;
  }
  const skill = row.get("component") === "skill:agent-orchestration";
  if (skill || event === "gate" || event === "usage") return true;
  return event === "quota-sample" || ad.observationOnly(row);
}
/**
 * What another command than `review-round` cannot rule out: it states its own range and hold text, so
 * a plan near its range is Python's to judge.
 */
function deferNearPlan(plans: po.PlanRows, forge: boolean, a: h.Row, git: Git) {
  const reviewed = po.reviewedPlans(plans);
  if (reviewed.length === 0) return;
  const range = po.planRange(a, git);
  const named = h.named(a.base) !== undefined;
  const near = (base: string | undefined) => reviewed.find((work) => work.base === base);
  const plan =
    !forge || (named && po.planSha(a.base) === undefined) ? reviewed[0] : near(range?.[0]);
  if (plan !== undefined) h.defer("unported review history");
}

function history(
  env: h.Env,
  path: string,
  brief: boolean,
  ref: RoundRef,
  raw: string,
  aliases: ad.Aliases,
  lines?: Parameters<io.PrepareReview>[0],
) {
  const plans = po.planRows(aliases);
  const numbered = numberedHistory(ref.raw);
  const scopeScan = ref.raw === "" ? undefined : rs.scopeScanner(raw);
  const visit = (row: ad.PyObject) => {
    if (outsideScope(row)) return;
    scopeScan?.visit(row);
    const label = row.get("ref");
    plans.visit(row);
    if (label === ref.label) numbered.visit(row, rs.canonProj(row.get("repo"), aliases) ?? null);
  };
  let hold: string | undefined;
  let verifyLedger = () => true;
  try {
    if (lines === undefined) verifyLedger = scan(path, env, !brief, visit);
    else visitLines(lines, visit);
  } catch (error) {
    if (!(error instanceof io.MalformedRowError)) throw error;
    if (ref.raw === "") return h.defer("malformed review ledger");
    hold = "hold review; " + error.message;
  }
  return { hold, scopeScan, plans, verifyLedger, capShadow: numbered.snapshot() };
}

function validProject(a: h.Row, checkout: string | undefined) {
  const project = ad.strip(h.named(a.repo) ?? checkout ?? "");
  return ad.validRepoName(project) ? project : undefined;
}

/**
 * `Repo-name` as `_selected_repo_policy` reads it: a directory's own policy, or else the repository
 * root's. Python names the project from `root`, and the hold from the directory it was given.
 */
function declaredProjects(
  journal: ReturnType<typeof e1.createReadJournal>,
  topOf: () => string | undefined,
  root: string,
  given: string,
) {
  const policyIn = (dir: string) =>
    ad.loadPolicy(dir, (file) => {
      const read = journal.readFile(join(dir, file));
      return read.kind === "file" ? read.bytes : undefined;
    });
  const declaredIn = (dir: string) => {
    const own = policyIn(dir);
    const name = (own.found ? own : policyIn(topOf() ?? dir)).fields.get("Repo-name");
    return name !== undefined && ad.validRepoName(name) ? name : undefined;
  };
  const checkout = declaredIn(root);
  return { checkout, verified: given === root ? checkout : declaredIn(given) };
}

const ordinaryRound = (a: h.Row) =>
  a.cmd === "review-round" && a.brief !== true && a.land !== true && !h.isSet(a.selection);

function inspectRound(a: h.Row, cwd: string, env: h.Env, typedDir: unknown = a.repo_dir) {
  const ref = classify(a);
  const rawRef = typeof a.ref === "string" ? a.ref : "";
  if (h.isSet(a.now)) h.nowIso(a.now);
  const journal = e1.createReadJournal();
  const ap = resolve(cwd, h.named(a.assets) ?? ad.assetsPath(env, env.HOME ?? ""));
  const path = resolve(cwd, h.named(a.ledger) ?? join(dirname(ap), "ledger.jsonl"));
  const assets = load(journal, ap, env, a.current_harness);
  const parent = ledgerParent(path);
  const aliases = ad.repoAliases(assets.map);
  const snapshot = () =>
    e1.rereadOnce(() => history(env, path, a.brief === true, ref, rawRef, aliases));
  const { hold, scopeScan, plans, verifyLedger, capShadow } = snapshot();
  const root = h.isStr(a.repo_dir)
    ? h.checkoutPath(a.repo_dir, cwd, env.HOME)
    : (io.toplevel({ cwd, env }) ?? cwd);
  const topOf = () => (existsSync(join(root, ".git")) ? root : io.toplevel({ cwd: root, env }));
  const { checkout, verified } = declaredProjects(
    journal,
    topOf,
    root,
    h.isStr(a.repo_dir) ? root : cwd,
  );
  const read = ad.checkoutGit({ cwd: root, env });
  const names = () => io.declaredNames(root, read);
  let listing: ReturnType<Git> | undefined;
  const git: Git = (args) =>
    args.length === 1 && args[0] === "remote" ? (listing ??= read(args)) : read(args);
  const fetched = new Set<string>();
  const project = validProject(a, checkout);
  const projCanon = project === undefined ? undefined : (ad.aliasRepo(project, aliases) ?? project);
  let [gitDone, fetchedDone] = [false, false];
  let identity: h.Row | undefined;
  const loadFetched = () => {
    if (!fetchedDone) {
      fetchedDone = true;
      for (const [, repo] of ad.fetchRepositories(git, ad.remoteNames(git))) fetched.add(repo);
    }
    return fetched;
  };
  function inspectGit() {
    if (gitDone) return identity;
    gitDone = true;
    if (
      hold === undefined &&
      (ref.forge?.name.includes("/") === true ||
        a.self_review !== true ||
        a.full === true ||
        po.reviewedPlans(plans).length > 0)
    ) {
      const top = topOf();
      if (top !== undefined) {
        ad.watchPlainGit(journal, top, env, ROUND_GIT);
        if (ref.forge?.name.includes("/") === true || a.full === true) loadFetched();
      }
    }
    return (identity = resolveRoundRef(ref, fetched, h.isStr(a.repo) && !h.isStr(a.repo_dir)));
  }
  let activeRepo: string | undefined;
  let active: rs.RoundScope | undefined;
  const req = {
    raw: rawRef,
    trimmed: ref.raw,
    label: ref.label,
    cap: a.cap === true,
    self: a.self_review === true,
    round: ordinaryRound(a),
  };
  const depsFor = (pastNames: () => readonly string[] | undefined) => ({
    aliases,
    reqId: (canon: string) => {
      const id = inspectGit();
      return id && rs.asPyRow(id.kind === "local" ? { ...id, namespace: canon } : id);
    },
    fetched: () => (inspectGit(), loadFetched()),
    isDisjoint: (other: string | undefined, repo: string) =>
      io.disjointFrom(other, repo, aliases, pastNames),
    shared: (ids: ReadonlySet<string>, projects: ReadonlySet<string>, repo: string) => {
      if (a.cmd !== "review-round") return undefined;
      const past = pastNames();
      if (past === undefined) return undefined;
      const declared = new Set(past.map((name) => ad.aliasRepo(name, aliases)));
      for (const other of projects)
        if (declared.has(ad.aliasRepo(other, aliases))) return undefined;
      const hit = io.sharedCommit(inputGit(root, env), ids);
      if (hit !== true) return hit;
      if (
        a.brief === true ||
        h.isSet(a.selection) ||
        verified === undefined ||
        ad.aliasRepo(verified, aliases) !== repo
      )
        return undefined;
      return true;
    },
    defer: h.defer,
    budget: rs.mixedBudget(assets.map, a, typedDir, path),
  });
  const buildFor = (repo: string, scanned: rs.ScopeScan) => {
    let loaded = false;
    let cached: readonly string[] | undefined;
    const passNames = () => {
      if (!loaded) {
        loaded = true;
        cached = names();
      }
      return cached;
    };
    const sc = rs.buildRoundScope(
      { ...req, repo: ad.aliasRepo(repo, aliases) ?? repo },
      depsFor(passNames),
      scanned,
    );
    loaded = false;
    cached = undefined;
    return {
      ...sc,
      recheck: () => {
        loaded = false;
        cached = undefined;
        return sc.recheck();
      },
    };
  };
  const scopeFor = (repo: string) => {
    const canon = ad.aliasRepo(repo, aliases) ?? repo;
    if (active !== undefined && activeRepo === canon) return active;
    activeRepo = canon;
    return (active = buildFor(canon, scopeScan ?? rs.scopeScanner(rawRef)));
  };
  const overlap = (seen: po.PlanRows, sc: rs.RoundScope) =>
    po.planOverlap(seen, sc.request, a, aliases, git);
  const admit = (repo: string, print?: h.Print, held = print) => {
    if (hold !== undefined || ref.raw === "") return hold;
    const sc = scopeFor(repo);
    if (a.cmd !== "review-round") {
      if (sc.hasMixed) h.defer("mixed review ref spellings");
      if (po.forgeShaped(sc.request)) deferNearPlan(plans, ref.forge !== undefined, a, git);
      return undefined;
    }
    const found = sc.conflict ? { plan: undefined } : overlap(plans, sc);
    if (found === undefined) return sc.unres?.inspectHold;
    const at = { cwd, env, assets: h.named(a.assets) ?? ad.assetsPath(env, env.HOME ?? "") };
    const text = po.planHold(found, a, { ...at, declared: verified, repoDir: typedDir, aliases });
    // Queue new diagnostics behind target warnings. Keep existing plan output order.
    const emit = sc.conflict || a.dirty === true ? held : print;
    for (const line of text.data) emit?.(line);
    return text.action;
  };
  if (hold === undefined && ref.raw !== "" && !h.isSet(a.selection) && projCanon !== undefined)
    scopeFor(projCanon);
  inspectGit();
  let current = verifyLedger;
  const counts = reviewCountView(rawRef, aliases, fetched, assets.map);
  const prepare = (
    repo: string,
    lines: Parameters<io.PrepareReview>[0],
    fresh: () => boolean,
  ): void => {
    const [latest, sc] = h.rechecked(() => {
      const seen = history(env, path, a.brief === true, ref, rawRef, aliases, lines);
      if (seen.hold !== undefined || seen.scopeScan === undefined)
        return [seen, undefined] as const;
      return [seen, buildFor(repo, seen.scopeScan)] as const;
    });
    if (
      latest.hold !== undefined ||
      !sameShadow(latest.capShadow, capShadow) ||
      sc?.conflict === true ||
      sc?.unres?.inspectHold !== undefined ||
      (sc !== undefined && overlap(latest.plans, sc) !== undefined)
    )
      throw new h.Changed("review inputs changed");
    if (sc !== undefined) {
      activeRepo = ad.aliasRepo(repo, aliases) ?? repo;
      active = sc;
    }
    counts.prepare(activeRepo, identity, latest.scopeScan);
    current = fresh;
  };
  const verify = (): undefined => {
    if (
      !sameParent(path, parent) ||
      !current() ||
      !journal.verify() ||
      h.rechecked(() => active?.recheck()) === true
    )
      throw new h.Changed("review inputs changed");
  };
  const scope =
    a.full === true ? io.reviewCheckoutRepo({ cwd: root, env }, aliases, root) : undefined;
  const shadowMatch: rs.RoundScope["shadowMatch"] = (r, ok, rd, p, ns) =>
    active === undefined ? ok : active.shadowMatch(r, ok, rd, p, ns);
  return {
    root,
    assets,
    admissionHold: admit,
    unresolvedSlot: counts.unresolvedSlot,
    capBundle: counts.bundle,
    git,
    identity,
    retryClaim: ref.forge?.name ?? "",
    retryRemotes: (repo: string) => {
      return scope !== undefined && scope === ad.aliasRepo(repo, aliases)
        ? fetched
        : new Set<string>();
    },
    eligible: (reader: string) => matchesSpelling(ref, reader),
    verify,
    prepare,
    label: ref.label,
    heldRepo: hold === undefined ? undefined : project,
    capShadow,
    shadowMatch,
    isSame: (r: h.Row | ad.PyObject, ok: boolean) => (active === undefined ? ok : active.isSame(r)),
    differences: () => active?.differences ?? [],
    resetShadow: () => active?.resetShadow(),
    hasMixed: (repo: string) =>
      ref.raw === "" || hold !== undefined ? false : scopeFor(repo).hasMixed,
  };
}
export type Admission = ReturnType<typeof inspectRound>;
export const admitRound: typeof inspectRound = inspectRound;
