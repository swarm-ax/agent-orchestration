import { existsSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

import * as e1 from "./entry-e1.ts";
import * as w from "./identity-witnesses.ts";
import * as io from "./node-round-adapters.ts";
import * as h from "./node-round-helpers.ts";
import { readReviewLines, type PrepareReview } from "./record-snapshot.ts";
import { checkoutPath, isAscii } from "./report-text.ts";
import * as ad from "./round-adapters.ts";
import { classify, matchesSpelling, number, resolveRoundRef } from "./round-claim.ts";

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

function verified(id: ReturnType<ad.PyObject["get"]>, ref: NonNullable<RoundRef["forge"]>) {
  if (!ad.isDict(id) || id.size !== 6 || id.get("version") !== 1) return false;
  if (id.get("kind") !== "pr" || id.get("item_id") !== ref.item) return false;
  if (id.get("authority") !== "github.com") return false;
  if (id.get("repo_path") !== ref.name.slice("github.com/".length)) return false;
  const proof = id.get("proof");
  if (!ad.isDict(proof) || proof.get("fetch") !== ref.name) return false;
  const size = ref.route === undefined ? 1 : 2;
  return proof.size === size && proof.get("route") === ref.route;
}

const unported = () => h.defer("unported review history");
// Identity uses the stored project verbatim, unlike the CLI's basename lookup.
function ledgerProject(value: unknown, aliases: ad.Aliases) {
  if (!h.isStr(value) || ad.strip(value) === "") return null;
  if (!isAscii(value) || h.CTRL.test(value)) unported();
  return aliases.get(value) ?? value;
}

function validateIdentity(ref: RoundRef, row: ad.PyObject, aliases: ad.Aliases, self: unknown) {
  const id = row.get("ref_identity");
  if (ref.forge) {
    if (!verified(id, ref.forge)) h.defer("unverified review history");
    return null;
  }
  const repo = ledgerProject(row.get("repo"), aliases);
  const valid = row.has("ref_identity")
    ? ad.isDict(id) &&
      w.ownLabel(row, ref.raw, ref.item !== undefined) &&
      repo !== null &&
      ledgerProject(id.get("namespace"), aliases) === repo
    : ref.raw === row.get("ref") && ref.raw.length !== 64;
  const localPr = w.localPr.test(ref.raw);
  if (!valid || (ref.item !== undefined && (!localPr || self === true)))
    h.defer("local ref collision");
  return repo;
}

function outsideScope(row: ad.PyObject) {
  const event = row.get("event");
  const skill = row.get("component") === "skill:agent-orchestration";
  if (skill && (event === "review-round" || event === "self-review" || event === "review-cap"))
    unported();
  if (event === "identity-correction") {
    if (typeof row.get("row_digest") === "string" && !h.withoutPython()) unported();
    return true;
  }
  return skill || event === "gate" || event === "usage" || event === "quota-sample";
}

const parentPointers = "parent_row_id amendment_of amends parent_digest".split(" ");
const linked = (
  "parent_conflict disputed_authorship " +
  "author_conflict obligation obligations disappearing_obligation"
).split(" ");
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
    const key = JSON.stringify([ledgerProject(row.get("repo"), aliases), local, base]);
    if (row.get("event") === "implementation") implementations.add(key);
    else if (row.get("event") === "review-round" && implementations.has(key)) {
      if (!bases.has(base)) bases.set(base, local ?? label);
    }
  }
  return { visit, bases };
}

// Only plan overlap needs a preflight tip. Target policy and advertised heads belong
// to the round's target reader, after argument and checkout validation.
function checkTips(git: Git, bases?: Map<string, string>) {
  if ((bases?.size ?? 0) === 0) return;
  const tips = new Set<string>();
  for (const remote of ad.remoteNames(git)) {
    const prefix = `refs/remotes/${remote}/`;
    const sym = git(["symbolic-ref", "--quiet", prefix + "HEAD"]);
    const branch = ad.strip(decoder().decode(sym.stdoutBytes));
    if (sym.code !== 0 || !branch.startsWith(prefix)) continue;
    const tip = git(["rev-parse", "--verify", "--quiet", branch + "^{commit}"]);
    if (tip.code !== 0 || !io.isCommitSha(ad.strip(tip.text))) continue;
    tips.add(ad.strip(tip.text));
  }
  for (const tip of tips) {
    if (tips.size === 1 && bases?.has(tip) === true)
      h.defer(h.localPlan("unported review history", bases.get(tip)));
  }
}

// Shadow readers also compare cap keys and _claim, even on cut labels.
function shadowCandidate(ref: RoundRef, label: string, id: ReturnType<ad.PyObject["get"]>) {
  if (io.capRefKey(label) === io.capRefKey(ref.label)) return true;
  const claim = ad.isDict(id) && id.get("external") === "unverified" ? id.get("local_id") : label;
  const item = ref.forge?.item ?? number.exec(ref.raw)?.[1];
  if (item === undefined || typeof claim !== "string") return false;
  return (
    claim.endsWith("#" + item) ||
    number.exec(claim)?.[1] === item ||
    (claim.includes("://") &&
      (claim.split(ad.pythonRegex("[/?#]")).includes(item) || h.CTRL.test(claim)))
  );
}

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
  const request = w.discoverRowKeys({}, ref.raw);
  const projects = io.sameRefProjects(ref.raw, aliases);
  const visit = (row: ad.PyObject) => {
    if (outsideScope(row)) return;
    if (parentPointers.some((key) => row.has(key))) unported();
    const label = row.get("ref");
    if (typeof label !== "string") {
      if (row.has("ref_identity")) unported();
      return;
    }
    const id = row.get("ref_identity");
    const ref_identity = ad.isDict(id) ? Object.fromEntries(id) : undefined;
    const candidate = { ref: label, ref_identity };
    if (!w.supportsWitnesses(candidate)) unported();
    if (ref.item !== undefined) plans.visit(row, label);
    if (label !== ref.label) {
      const keys = w.discoverRowKeys(candidate);
      const direct = w.sharesDirectWitness(request, keys, row.get("event"), label, ref.raw);
      if (!direct && !shadowCandidate(ref, label, id)) return;
      if (ref.forge?.route !== undefined) h.defer("--ref URL needs argparse");
      return h.defer("mixed review ref spellings");
    }
    if (linked.some((key) => row.has(key))) unported();
    projects.add(row, ledgerProject(row.get("repo"), aliases));
    if (ad.pyTruthy(row.get("cap_cycle"))) unported();
    if (a.ref !== ref.raw) unported();
    numbered.visit(row, validateIdentity(ref, row, aliases, a.self_review));
  };
  let hold: string | undefined;
  let verifyLedger = () => true;
  try {
    if (lines === undefined) verifyLedger = scan(path, env, a.brief !== true, visit);
    else visitLines(lines, visit);
  } catch (error) {
    if (!(error instanceof io.MalformedRowError)) throw error;
    if (ref.raw === "" || ad.inspectsTarget(a)) return h.defer("malformed review ledger");
    hold = "hold review; " + error.message;
  }
  const base = h.named(a.base)?.toLowerCase();
  const overlaps = base !== undefined && (!io.isCommitSha(base) || plans.bases.has(base));
  if (plans.bases.size > 0 && (!ref.forge || overlaps))
    h.defer(
      h.localPlan(
        "unported review history",
        plans.bases.get(base ?? "") ?? [...plans.bases][0]?.[1],
      ),
    );
  const capShadow = numbered.snapshot();
  const admissionHold = (repo: string, names: io.History) => {
    if (capShadow.prior && a.cap !== true) return unported();
    if (projects.onlyDisjoint(repo, names)) return hold;
    if (w.localPr.test(ref.raw)) return unported();
    return h.defer("cross-project ref requires Python admission");
  };
  const bases = base === undefined && !h.isSet(a.head) ? plans.bases : undefined;
  return { hold, admissionHold, bases, verifyLedger, capShadow };
}

function validProject(a: h.Row, checkout: string | undefined) {
  const project = ad.strip(h.named(a.repo) ?? checkout ?? "");
  return ad.validRepoName(project) ? project : undefined;
}

function inspectRound(a: h.Row, cwd: string, env: h.Env) {
  const ref = classify(a);
  if (h.isSet(a.now)) h.nowIso(a.now);
  const journal = e1.createReadJournal();
  const ap = resolve(cwd, h.named(a.assets) ?? ad.assetsPath(env, env.HOME ?? ""));
  const path = resolve(cwd, h.named(a.ledger) ?? join(dirname(ap), "ledger.jsonl"));
  const assets = load(journal, ap, env, a.current_harness);
  const parent = ledgerParent(path);
  const aliases = ad.repoAliases(assets.map);
  const snapshot = () => e1.rereadOnce(() => history(env, path, a, ref, aliases));
  let { hold, admissionHold, bases, verifyLedger, capShadow } = snapshot();
  const root = h.isStr(a.repo_dir)
    ? checkoutPath(a.repo_dir, cwd, env.HOME)
    : (io.toplevel({ cwd, env }) ?? cwd);
  const policy = ad.loadPolicy(root, (file) => {
    const read = journal.readFile(join(root, file));
    return read.kind === "file" ? read.bytes : undefined;
  });
  const checkout = policy.fields.get("Repo-name");
  const read = ad.checkoutGit({ cwd: root, env });
  const names = () => io.declaredNames(root, read);
  const admit = (repo: string) => admissionHold(repo, names);
  const project = validProject(a, checkout);
  if (!h.isSet(a.selection) && project !== undefined)
    admit(ad.aliasRepo(project, aliases) ?? project);
  let listing: ReturnType<Git> | undefined;
  const git: Git = (args) =>
    args.length === 1 && args[0] === "remote" ? (listing ??= read(args)) : read(args);
  const fetched = new Set<string>();
  function inspectGit() {
    if (
      hold === undefined &&
      (ref.forge?.name.includes("/") === true || a.self_review !== true || a.full === true)
    ) {
      const top = existsSync(join(root, ".git")) ? root : io.toplevel({ cwd: root, env });
      if (top !== undefined) {
        ad.watchPlainGit(journal, top, env, ROUND_GIT);
        checkTips(git, bases);
        if (ref.forge?.name.includes("/") === true || a.full === true)
          for (const [, repo] of ad.fetchRepositories(git, ad.remoteNames(git))) fetched.add(repo);
      }
    }
    return resolveRoundRef(ref, fetched, h.isStr(a.repo) && !h.isStr(a.repo_dir));
  }
  const original = ref.label;
  const identity = inspectGit();
  if (original !== ref.label && hold === undefined) {
    ({ hold, admissionHold, bases, verifyLedger, capShadow } = snapshot());
    if (!h.isSet(a.selection) && project !== undefined)
      admit(ad.aliasRepo(project, aliases) ?? project);
  }
  let current = verifyLedger;
  const prepare = (
    repo: string,
    lines: Parameters<PrepareReview>[0],
    fresh: () => boolean,
  ): void => {
    const [latest, held] = h.rechecked(() => {
      const seen = history(env, path, a, ref, aliases, lines);
      return [seen, seen.admissionHold(ad.aliasRepo(repo, aliases) ?? repo, names)] as const;
    });
    if (
      held !== undefined ||
      !w.sameShadow(latest.capShadow, capShadow) ||
      latest.bases?.size !== bases?.size ||
      (latest.bases !== undefined &&
        [...latest.bases.keys()].some((base) => bases?.has(base) !== true))
    )
      throw new h.Changed("review inputs changed");
    current = fresh;
  };
  const verify = (): undefined => {
    if (!sameParent(path, parent) || !current() || !journal.verify())
      throw new h.Changed("review inputs changed");
  };
  const scope =
    a.full === true ? io.reviewCheckoutRepo({ cwd: root, env }, aliases, root) : undefined;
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
  };
}
export type Admission = ReturnType<typeof inspectRound>;
export const admitRound: typeof inspectRound = inspectRound;
