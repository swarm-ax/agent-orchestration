// #617 B7a P4c: real RecordPorts factory with retired-identity fixed values.
import { mkdirSync } from "node:fs";

import { checkoutIdentity } from "./checkout-identity.ts";
import { inputGit, nodeCapHistory, nodeCapHooks } from "./node-cap-hooks.ts";
import * as ad from "./node-round-adapters.ts";
import * as h from "./node-round-helpers.ts";
import * as io from "./node-round-io.ts";
import { reconcileMergedLineage } from "./reconcile-merged.ts";
import {
  recordReview,
  type RecordInput,
  type RecordPorts,
  type RecordedTurn,
} from "./record-review.ts";
import { refRows } from "./ref-rows.ts";
import { reviewHistoryContext } from "./review-context.ts";

let dryRecord = false;

type Reconciling = RecordPorts & { readonly reconcile?: (dry?: RecordedTurn) => void };

function memoizeCheckout(ports: RecordPorts): RecordPorts {
  const ids = new Map<string, ReturnType<RecordPorts["checkoutIdentity"]>>();
  const patches = new Map<string, ReturnType<RecordPorts["cap"]["patch"]["patchId"]>>();
  let head: { v: ReturnType<RecordPorts["turn"]["checkoutHead"]> } | undefined;
  let policy: { v: ReturnType<RecordPorts["cap"]["roundPolicy"]> } | undefined;
  return {
    ...ports,
    checkoutIdentity: (rev) => {
      const k = typeof rev === "string" ? rev : "\0";
      const hit = ids.get(k);
      if (hit !== undefined) return hit;
      const got = ports.checkoutIdentity(rev);
      ids.set(k, got);
      return got;
    },
    turn: { ...ports.turn, checkoutHead: () => (head ??= { v: ports.turn.checkoutHead() }).v },
    cap: {
      ...ports.cap,
      roundPolicy: () => (policy ??= { v: ports.cap.roundPolicy() }).v,
      patch: {
        ...ports.cap.patch,
        patchId: (b, hd) => {
          const k = `${String(b)}\0${String(hd)}`;
          const hit = patches.get(k);
          if (hit !== undefined) return hit;
          const got = ports.cap.patch.patchId(b, hd);
          patches.set(k, got);
          return got;
        },
      },
    },
  };
}

/** Preflight before makedirs/lock so no Defer follows folder creation (Check #64). */
export function runNodeRecord(inp: RecordInput, ports: Reconciling): RecordedTurn {
  const cached = memoizeCheckout(ports);
  const dryWrite = Object.assign(
    // A block, not a comma expression: scriptc 0.5.2 fails internally on the latter.
    (
      row: h.Row,
      _admit?: () => string | undefined,
      _ready?: () => void,
      _companion?: h.Row,
      preceding?: readonly h.Row[],
    ): ReturnType<RecordPorts["write"]> => {
      const seal = { host: "dry", key: "0".repeat(32), version: h.installedVersion() };
      for (const prev of preceding ?? []) io.reviewLine(prev, seal);
      io.reviewLine(row, seal);
      return undefined;
    },
    { check: ports.write.check },
  );
  const noLock = {
    locks: { lock: <T>(_p: string, w: () => T) => w() },
    makedirs: () => undefined,
  };
  dryRecord = true;
  let dry: RecordedTurn | undefined;
  try {
    dry = recordReview(
      { ...inp, beforeWrite: () => undefined },
      {
        ...cached,
        ...noLock,
        cap: { ...cached.cap, lineageStart: () => undefined },
        write: dryWrite,
      },
    );
  } catch (error) {
    if (error instanceof h.Defer || h.deferralReason(error) !== undefined) throw error;
  } finally {
    dryRecord = false;
  }
  ports.reconcile?.(dry); // Before the reviews lock.
  try {
    return recordReview(inp, cached);
  } catch (error) {
    if (error instanceof h.Changed) throw error;
    const why = error instanceof h.Defer ? error.message : h.deferralReason(error);
    if (why === "the ledger changed meanwhile") throw error;
    if (why !== undefined) {
      return {
        kind: "invalid",
        message: `review ledger state changed under lock (${why}); inspect ${inp.path} and rerun review-round`,
      };
    }
    throw error;
  }
}
function recordReviewCi(
  a: h.Row,
  files: ReturnType<typeof io.forge.nodeStateFiles>,
  env: h.Env,
): RecordPorts["tail"]["ci"] {
  return (eff, emit) => {
    const forgeState = h.named(a.forge_state) ?? null;
    if (ad.truthy(eff.candidate_sha256)) {
      if (forgeState !== null) emit("advisory: verify forge CI on the resulting commit");
      return { failed: [], fixes: [] };
    }
    const read = io.forge.reviewForgeCi(
      files,
      env,
      forgeState,
      h.isStr(eff.ref) ? eff.ref : "",
      h.named(eff.head) ?? null,
      emit,
    );
    if (read.redCi !== null) {
      if (eff.red_ci !== undefined && eff.red_ci !== null && eff.red_ci !== read.redCi) {
        return `use the original CI result for review ${String(eff.run_id)} or pass a new reviewer turn ID`;
      }
      return { failed: read.failed, fixes: read.fixes, fields: { red_ci: read.redCi } };
    }
    return { failed: read.failed, fixes: read.fixes };
  };
}

function targetFields(t: NonNullable<RecordInput["target"]>): h.Row {
  return {
    reviewable: t.reviewable,
    tip: t.tip ?? null,
    skillHold: t.skillHold ?? null,
    policy: t.policy,
    version: t.version ?? null,
  };
}

function isSameTarget(
  initial: RecordInput["target"],
  a: h.Row,
  dir: string,
  assets: h.RoundAssets,
  env: h.Env,
  cached?: ad.Git,
): boolean {
  if (initial === undefined) return false;
  const now = io.nodeTarget(a, dir, assets, env, () => undefined, cached);
  return initial.gathered !== undefined && now.gathered !== undefined
    ? ad.pyEquals(initial.gathered, now.gathered)
    : ad.pyEquals(targetFields(initial), targetFields(now));
}

export function nodeRecordPorts(
  inp: RecordInput,
  o: {
    admission?: h.Admission;
    beforeRecordWrite?: (row: h.Row) => void;
    onReviewWrite?: (repo: string) => void;
    lockBudget?: import("./reviews-lock.ts").ReviewsLockBudget;
    a: h.Row;
    repoDir: string;
    repo: string;
    catalog?: (() => ad.Catalog) | undefined;
    assets: h.RoundAssets;
    env: h.Env;
    cwd: string;
    print: h.Print;
    heldPrint?: h.Print | undefined;
    retry: (r: h.Row, runs: readonly string[]) => string;
  },
): Reconciling {
  const { a, repoDir: dir, repo, assets, env, cwd, print, retry } = o;
  const { path, aliases } = inp;
  const [slot, git] = [o.admission?.unresolvedSlot, io.checkoutGit({ cwd: dir, env })];
  const [batchGit, files] = [inputGit(dir, env), io.forge.nodeStateFiles(cwd)];
  const historyLines: string[] = [];
  let seen = new Set<string>([repo]);
  const assetsFile = h.named(a.assets) ?? ad.assetsPath(env, env.HOME ?? "");
  let loadedCatalog: ad.Catalog | undefined;
  const catalog = (): ad.Catalog => {
    if (loadedCatalog !== undefined) return loadedCatalog;
    try {
      loadedCatalog = o.catalog?.() ?? ad.loadTextCatalog(ad.catalogFile(a.catalog), assetsFile);
      return loadedCatalog;
    } catch (err) {
      if (err instanceof h.Defer || h.deferralReason(err) !== undefined) throw err;
      throw new io.forge.PyValueError("pass a readable --catalog for range-diff evidence");
    }
  };
  const emit = (l: string) => {
    if (!dryRecord) historyLines.push(l);
  };
  const match = (row: h.Row, ok: boolean, reader: string) =>
    o.admission
      ? o.admission.shadowMatch(row, ok, reader, emit, seen) && o.admission.eligible(reader)
      : ok;
  const ev: RecordPorts["tail"]["evidence"] = (eff, t, v) => {
    const orchestratorRuns = () =>
      h.reviewAuthorRuns(inp.path, eff.ref, seen, inp.aliases, {
        strict: true,
        roles: ["orchestrator"],
        shadowMatch: match,
      });
    const allowSameFamily = ad.rangeDiscovery({
      args: a,
      policy: inp.options.cross_family_high_risk,
      assets: assets.map,
      now: () => h.stampToNow(h.nowIso(a.now)),
      path,
      effective: eff,
      names: seen,
      aliases,
      match: (row, hit) => match(row, hit, "scope"),
    });
    const input = {
      effective: eff,
      n: t.n,
      rows: v.rows,
      explicit: Array.isArray(t.record.resolves) ? (t.record.resolves as string[]) : [],
      options: inp.options as unknown as ad.ReviewOptions,
      retry,
    };
    if (eff.scope === "merge-resolution")
      return h.validateReviewEvidence({
        ...input,
        merge: {
          git,
          repoDir: dir,
          path: inp.path,
          aliases: inp.aliases,
          implementerRuns: t.implementers,
          orchestratorRuns,
          preserves: (source, target) => ad.preservesPatch(git, source, target),
          requested: t.requested,
          a,
          catalog,
          env,
          chainAutomaticMerges: h.isSet(inp.options.chain_automatic_merges),
          crossFamilyHighRisk: h.isSet(inp.options.cross_family_high_risk),
          allowSameFamily,
        },
      });
    return h.validateReviewEvidence({
      ...input,
      context: {
        git: batchGit,
        repoDir: dir,
        commandArgs: a,
        catalog,
        authorFor: ad.implementationReceipts(path, String(eff.repo), String(eff.ref), aliases),
        implementerRuns: t.implementers,
        rangeAuthorRuns: ["scope", "old_base", "old_head"].some((k) => Object.hasOwn(eff, k))
          ? new Set([...t.implementers, ...orchestratorRuns()])
          : t.implementers,
        allowSameFamily,
        chainAutomaticMerges: inp.options.chain_automatic_merges === true,
        crossFamilyHighRisk: inp.options.cross_family_high_risk,
        textOnlyPaths: inp.options.text_only_paths,
      },
    });
  };
  const tail = h.nodeTailHooks({
    adjudicate: inp.adjudicate,
    adjudicateValues: Array.isArray(a.adjudicate) ? a.adjudicate : undefined,
    options: inp.options,
    retry,
    ledgerPath: inp.path,
    reconcile: ad.reconcileAdjudicatedVerdict,
    validateEvidence: ev,
    repoDir: dir,
    env,
    ci: recordReviewCi(a, files, env),
  });
  const turn: RecordPorts["turn"] = {
    retry,
    checkoutHead: () => ad.reviewCommit(git, "HEAD"),
    shadowMatch: (r, ok) => match(r, ok, "moved"),
    historyContext: () =>
      reviewHistoryContext(
        {
          path: inp.path,
          aliases: inp.aliases,
          row: inp.record,
          now: io.parseStamp(inp.now).micros,
          catalog,
          assets: assets.map,
          commandArgs: a,
        },
        emit,
      ),
    implementerRuns: () =>
      h.reviewAuthorRuns(inp.path, inp.record.ref, seen, inp.aliases, {
        strict: true,
        shadowMatch: match,
      }),
    fullCoverage: (earlier, base, delta) => {
      const checkCoverage = ad.hasFullCoverage;
      return checkCoverage(
        earlier.map((row, idx) => [idx + 1, row] as const),
        base,
        delta,
      );
    },
    bindCandidate: (record, previous) => ad.bindStaged(batchGit, record, previous),
    mergeRequest: (record) => ad.mergeRequest(git, dir, record, a),
    sameTarget: () => isSameTarget(inp.target, a, dir, assets, env, o.admission?.git),
  };
  let loaded: ReturnType<RecordPorts["entries"]> = [];
  const entries: RecordPorts["entries"] = () =>
    (loaded = [
      ...ad.reviewEntries(inp.path, {
        events: ["review-round", "self-review", "escalate", "select"],
        strict: true,
      }),
    ]);
  const [ledgerPath, assetsPath] = [h.named(a.ledger), h.named(a.assets)];
  const target = {
    cwd,
    ...(ledgerPath === undefined ? {} : { ledgerPath }),
    ...(assetsPath === undefined ? {} : { assetsPath }),
  };
  const written = () => {
    historyLines.splice(0).forEach(print);
    o.onReviewWrite?.(repo);
  };
  return {
    reconcile: (dry) => {
      if (dry?.kind === "recorded" && dry.written) o.beforeRecordWrite?.(dry.row);
      reconcileMergedLineage({
        dry,
        tip: inp.target?.tip,
        env,
        repoDir: dir,
        target,
        entries: () => loaded,
        aliases: () => io.repoAliases(assets.map),
      });
    },
    env,
    ...(o.lockBudget === undefined ? {} : { locks: o.lockBudget }),
    repoTransfers: h.preference(assets.map, "review.repo_transfers"),
    legacyItemRefs: h.preference(assets.map, "review.legacy_item_refs"),
    realpath: (f) => files.realpath(f),
    makedirs: (d) => mkdirSync(d, { recursive: true }),
    preflight: (lines, current) => {
      historyLines.length = 0;
      o.admission?.resetShadow();
      o.admission?.prepare(repo, lines, current);
    },
    accepted: () => historyLines.splice(0).forEach(o.heldPrint ?? print),
    refresh: o.admission?.verify ?? (() => undefined),
    checkoutIdentity: (rev) => {
      const ids = checkoutIdentity(
        dir,
        { baseTip: null, aliases: inp.aliases, revision: typeof rev === "string" ? rev : "HEAD" },
        git,
      );
      seen = new Set([...seen, ...ids.names]);
      return ids.names;
    },
    refRows: (names) => {
      const copy = new Set(names);
      refRows(inp.path, inp.record.ref, copy, dir, { strict: true, git, shadowMatch: match });
      seen = new Set([...seen, ...copy]);
      return [...copy].filter((n) => !names.has(n));
    },
    entries,
    adjudicationHistory: () => ad.readAdjudicationRows(inp.path),
    shadowMatch: match,
    turn,
    cap: nodeCapHooks(a, dir, repo, inp, env, retry, assets, cwd, match, slot),
    tail,
    redesignRounds: () => nodeCapHistory(inp.path, repo, inp.record.ref, inp.aliases, match).rounds,
    decorate: (row) =>
      io.decorateLocal(row, a.ref, o.admission?.identity, o.admission?.differences()),
    admit: o.admission?.verify ?? (() => undefined),
    write: io.reviewWriter(
      inp.path,
      { map: assets.map, text: assets.text },
      { env, skillVersion: h.installedVersion(), written },
    ),
  };
}
