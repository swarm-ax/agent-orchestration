// #617 B7a P4c: real RecordPorts factory with retired-identity fixed values.
import { mkdirSync } from "node:fs";

import { checkoutIdentity } from "./checkout-identity.ts";
import { nodeCapHooks } from "./node-cap-hooks.ts";
import * as ad from "./node-round-adapters.ts";
import * as h from "./node-round-helpers.ts";
import * as io from "./node-round-io.ts";
import type { ReviewOptions } from "./outcome.ts";
import {
  recordReview,
  type RecordInput,
  type RecordPorts,
  type RecordedTurn,
} from "./record-review.ts";
import { refRows } from "./ref-rows.ts";
import { reviewHistoryContext } from "./review-context.ts";

let dryRecord = false;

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
export function runNodeRecord(inp: RecordInput, ports: RecordPorts): RecordedTurn {
  const cached = memoizeCheckout(ports);
  const dryWrite = Object.assign(
    // A block, not a comma expression: scriptc 0.5.2 fails internally on the latter.
    (row: h.Row): ReturnType<RecordPorts["write"]> => {
      io.reviewLine(row, { host: "dry", key: "0".repeat(32), version: h.installedVersion() });
      return undefined;
    },
    { check: ports.write.check },
  );
  const noLock = {
    locks: { lock: <T>(_p: string, w: () => T) => w() },
    makedirs: () => undefined,
  };
  dryRecord = true;
  try {
    recordReview(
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
export function nodeRecordPorts(
  inp: RecordInput,
  o: {
    admission?: h.Admission;
    lockBudget?: import("./reviews-lock.ts").ReviewsLockBudget;
    a: h.Row;
    repoDir: string;
    repo: string;
    assets: h.RoundAssets;
    env: h.Env;
    cwd: string;
    print: h.Print;
    retry: (r: h.Row, runs: readonly string[]) => string;
  },
): RecordPorts {
  const { a, repoDir: dir, repo, assets, env, cwd, print, retry } = o;
  const [git, files] = [io.checkoutGit({ cwd: dir, env }), io.forge.nodeStateFiles(cwd)];
  const historyLines: string[] = [];
  let seen = new Set<string>([repo]);
  const ev: RecordPorts["tail"]["evidence"] = (eff, t, v) =>
    h.validateReviewEvidence({
      effective: eff,
      n: t.n,
      rows: v.rows,
      explicit: Array.isArray(t.record.resolves) ? (t.record.resolves as string[]) : [],
      options: inp.options as unknown as ReviewOptions,
      retry,
    });
  const tail = {
    ...h.nodeTailHooks({ adjudicate: inp.adjudicate, validateEvidence: ev, repoDir: dir, env }),
    ci: (eff: h.Row): ReturnType<RecordPorts["tail"]["ci"]> =>
      h.isSet(a.forge_state) || h.isSet(eff.candidate_sha256)
        ? h.defer("review CI read is not ported")
        : { failed: [], fixes: [] },
  };
  const turn: RecordPorts["turn"] = {
    retry,
    checkoutHead: () => ad.reviewCommit(git, "HEAD"),
    shadowMatch: (_r, ok) => ok,
    historyContext: () =>
      reviewHistoryContext(
        {
          path: inp.path,
          aliases: inp.aliases,
          row: inp.record,
          now: Math.floor(io.parseStamp(inp.now).micros / 1_000_000),
          canonical: (m) => m,
          assets: assets.map,
          commandArgs: a,
        },
        (line) => {
          if (!dryRecord) historyLines.push(line);
        },
      ),
    implementerRuns: () =>
      h.reviewAuthorRuns(inp.path, inp.record.ref, seen, inp.aliases, { strict: true }),
    fullCoverage: () => h.defer("delta coverage check is not ported"),
    bindCandidate: () => h.defer("staged candidates are not ported"),
    mergeRequest: () => h.defer("--merge-from is not ported"),
    sameTarget: () => h.defer("target recheck is not ported"),
  };
  return {
    env,
    ...(o.lockBudget === undefined ? {} : { locks: o.lockBudget }),
    repoTransfers: h.preference(assets.map, "review.repo_transfers"),
    legacyItemRefs: h.preference(assets.map, "review.legacy_item_refs"),
    realpath: (f) => files.realpath(f),
    makedirs: (d) => mkdirSync(d, { recursive: true }),
    preflight: (lines, current) => {
      historyLines.length = 0;
      o.admission?.prepare(repo, lines, current);
    },
    accepted: () => historyLines.splice(0).forEach(print),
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
      refRows(inp.path, inp.record.ref, copy, dir, { strict: true, git });
      seen = new Set([...seen, ...copy]);
      return [...copy].filter((n) => !names.has(n));
    },
    entries: () => [
      ...ad.reviewEntries(inp.path, {
        events: ["review-round", "self-review", "escalate", "select"],
        strict: true,
      }),
    ],
    shadowMatch: (_r, ok) => ok,
    turn,
    cap: nodeCapHooks(a, dir, repo, inp, env, retry),
    tail,
    redesignRounds: () => h.defer("redesign rounds are handled in P5"),
    decorate: (row) => io.decorateLocal(row, a.ref, o.admission?.identity),
    admit: o.admission?.verify ?? (() => undefined),
    write: io.reviewWriter(
      inp.path,
      { map: assets.map, text: assets.text },
      { env, skillVersion: h.installedVersion() },
    ),
  };
}
