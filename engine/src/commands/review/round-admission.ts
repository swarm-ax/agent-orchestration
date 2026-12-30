import { existsSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

import * as e1 from "./entry-e1.ts";
import * as w from "./identity-witnesses.ts";
import * as io from "./node-round-adapters.ts";
import * as h from "./node-round-helpers.ts";
import { readReviewLines, type PrepareReview } from "./record-snapshot.ts";
import * as ad from "./round-adapters.ts";
import { classify, matchesSpelling, number, resolveRoundRef } from "./round-claim.ts";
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

function visitLines(lines: Parameters<PrepareReview>[0], visit: (row: ad.PyObject) => void) {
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
      const read = readReviewLines(view, env, save);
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
const planSha = (value: unknown) => ad.strip(h.named(value) ?? "").toLowerCase();
function planIndex(aliases: ad.Aliases) {
  const implementations = new Set<string>();
  const bases = new Map<string, string>(); // to the first plan reviewed on it
  function visit(row: ad.PyObject, label: string) {
    const base = planSha(row.get("base"));
    const head = planSha(row.get("head"));
    if (base === head || !io.isCommitSha(base) || !io.isCommitSha(head)) return;
    const id = row.get("ref_identity");
    const local = ad.isDict(id) ? h.named(id.get("local_id")) : label;
    if (ad.isDict(id)) {
      if (id.get("kind") !== "local" || local === undefined) return;
    } else if (label.length === 64 || ad.forgeRef(label) || number.test(label)) return;
    const key = JSON.stringify([rs.canonProj(row.get("repo"), aliases) ?? null, local, base]);
    if (row.get("event") === "implementation") implementations.add(key);
    else if (row.get("event") === "review-round" && implementations.has(key)) {
      if (!bases.has(base)) bases.set(base, local ?? label);
    }
  }
  return { visit, bases };
}

// Only plan overlap needs a preflight tip. Target policy and advertised heads belong
// to the round's target reader, after argument and checkout validation.
const REF_LINES = ad.pythonRegex(String.raw`^[\n -~]*\Z`);
/** Python's target tip: the one object every `refs/remotes/**\/HEAD` names, direct or symbolic. */
function checkTips(git: Git, bases?: Map<string, string>) {
  if ((bases?.size ?? 0) === 0) return;
  const listed = git(["for-each-ref", "--format=%(refname) %(objectname)", "refs/remotes"]);
  const text = decoder().decode(listed.stdoutBytes);
  if (listed.code !== 0 || !REF_LINES.test(text)) h.defer("unported review history");
  const tips = new Set<string>();
  for (const line of text.split("\n")) {
    const [name, tip] = line.split(" ");
    if (name?.endsWith("/HEAD") === true && tip !== undefined) tips.add(tip);
  }
  tips.forEach((tip) => {
    if (tips.size === 1 && bases?.has(tip) === true)
      h.defer(h.localPlan("unported review history", bases.get(tip)));
  });
}

/** A plan holds these refs only on its base: the supplied one or checkTips', which `--self` skips. */
const holdsByBase = (a: h.Row, ref: RoundRef) =>
  ref.forge !== undefined || (a.cap === true && a.self_review !== true && w.localPr.test(ref.raw));

function history(
  env: h.Env,
  path: string,
  a: h.Row,
  ref: RoundRef,
  aliases: ad.Aliases,
  lines?: Parameters<PrepareReview>[0],
) {
  const plans = planIndex(aliases);
  const numbered = w.numberedHistory(ref.raw);
  const rawRef = typeof a.ref === "string" ? a.ref : "";
  const scopeScan = ref.raw === "" ? undefined : rs.scopeScanner(rawRef);
  const visit = (row: ad.PyObject) => {
    if (outsideScope(row)) return;
    scopeScan?.visit(row);
    const label = row.get("ref");
    if (ref.item !== undefined && typeof label === "string") plans.visit(row, label);
    if (label === ref.label) numbered.visit(row, rs.canonProj(row.get("repo"), aliases) ?? null);
  };
  let hold: string | undefined;
  let verifyLedger = () => true;
  try {
    if (lines === undefined) verifyLedger = scan(path, env, a.brief !== true, visit);
    else visitLines(lines, visit);
  } catch (error) {
    if (!(error instanceof io.MalformedRowError)) throw error;
    if (ref.raw === "") return h.defer("malformed review ledger");
    hold = "hold review; " + error.message;
  }
  const base = h.named(a.base)?.toLowerCase();
  const overlaps = base !== undefined && (!io.isCommitSha(base) || plans.bases.has(base));
  // Like a forge ref, a numbered cap holds only on a plan's base: the supplied one or checkTips'.
  if (plans.bases.size > 0 && (!holdsByBase(a, ref) || overlaps))
    h.defer(
      h.localPlan(
        "unported review history",
        plans.bases.get(base ?? "") ?? [...plans.bases][0]?.[1],
      ),
    );
  const bases = base === undefined && !h.isSet(a.head) ? plans.bases : undefined;
  return { hold, scopeScan, bases, verifyLedger, capShadow: numbered.snapshot() };
}

function validProject(a: h.Row, checkout: string | undefined) {
  const project = ad.strip(h.named(a.repo) ?? checkout ?? "");
  return ad.validRepoName(project) ? project : undefined;
}

function inspectRound(a: h.Row, cwd: string, env: h.Env) {
  const ref = classify(a);
  const rawRef = typeof a.ref === "string" ? a.ref : "";
  if (h.isSet(a.now)) h.nowIso(a.now);
  const journal = e1.createReadJournal();
  const ap = resolve(cwd, h.named(a.assets) ?? ad.assetsPath(env, env.HOME ?? ""));
  const path = resolve(cwd, h.named(a.ledger) ?? join(dirname(ap), "ledger.jsonl"));
  const assets = load(journal, ap, env, a.current_harness);
  const parent = ledgerParent(path);
  const aliases = ad.repoAliases(assets.map);
  const snapshot = () => e1.rereadOnce(() => history(env, path, a, ref, aliases));
  const { hold, scopeScan, bases, verifyLedger, capShadow } = snapshot();
  const root = h.isStr(a.repo_dir)
    ? h.checkoutPath(a.repo_dir, cwd, env.HOME)
    : (io.toplevel({ cwd, env }) ?? cwd);
  const policy = ad.loadPolicy(root, (file) => {
    const read = journal.readFile(join(root, file));
    return read.kind === "file" ? read.bytes : undefined;
  });
  const checkout = policy.fields.get("Repo-name");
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
      (ref.forge?.name.includes("/") === true || a.self_review !== true || a.full === true)
    ) {
      const top = existsSync(join(root, ".git")) ? root : io.toplevel({ cwd: root, env });
      if (top !== undefined) {
        ad.watchPlainGit(journal, top, env, ROUND_GIT);
        checkTips(git, bases);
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
  };
  const deps = {
    aliases,
    reqId: (canon: string) => {
      const id = inspectGit();
      return id && rs.asPyRow(id.kind === "local" ? { ...id, namespace: canon } : id);
    },
    fetched: () => (inspectGit(), loadFetched()),
    isDisjoint: (other: string | undefined, repo: string) =>
      io.disjointFrom(other, repo, aliases, names),
    defer: h.defer,
  };
  const buildFor = (repo: string, scanned: rs.ScopeScan) =>
    rs.buildRoundScope({ ...req, repo: ad.aliasRepo(repo, aliases) ?? repo }, deps, scanned);
  const scopeFor = (repo: string) => {
    const canon = ad.aliasRepo(repo, aliases) ?? repo;
    if (active !== undefined && activeRepo === canon) return active;
    activeRepo = canon;
    return (active = buildFor(canon, scopeScan ?? rs.scopeScanner(rawRef)));
  };
  const admit = (repo: string) => {
    if (hold !== undefined || ref.raw === "") return hold;
    const sc = scopeFor(repo);
    if (a.cmd !== "review-round" && sc.hasMixed) h.defer("mixed review ref spellings");
    return undefined;
  };
  if (hold === undefined && ref.raw !== "" && !h.isSet(a.selection) && projCanon !== undefined)
    scopeFor(projCanon);
  inspectGit();
  let current = verifyLedger;
  const prepare = (
    repo: string,
    lines: Parameters<PrepareReview>[0],
    fresh: () => boolean,
  ): void => {
    const [latest, sc] = h.rechecked(() => {
      const seen = history(env, path, a, ref, aliases, lines);
      if (seen.hold !== undefined || seen.scopeScan === undefined)
        return [seen, undefined] as const;
      return [seen, buildFor(repo, seen.scopeScan)] as const;
    });
    if (
      latest.hold !== undefined ||
      !w.sameShadow(latest.capShadow, capShadow) ||
      latest.bases?.size !== bases?.size ||
      (latest.bases !== undefined &&
        [...latest.bases.keys()].some((base) => bases?.has(base) !== true))
    )
      throw new h.Changed("review inputs changed");
    if (sc !== undefined) {
      activeRepo = ad.aliasRepo(repo, aliases) ?? repo;
      active = sc;
    }
    current = fresh;
  };
  const verify = (): undefined => {
    if (!sameParent(path, parent) || !current() || !journal.verify())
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
