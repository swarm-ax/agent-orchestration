// #617 B7a P4c: real RecordPorts factory with retired-identity fixed values.
import { mkdirSync } from "node:fs";

import { checkoutIdentity } from "./checkout-identity.ts";
import { nodeCapHooks } from "./node-cap-hooks.ts";
import * as ad from "./node-round-adapters.ts";
import * as h from "./node-round-helpers.ts";
import * as io from "./node-round-io.ts";
import type { ReviewOptions } from "./outcome.ts";
import { recordReview, type RecordInput, type RecordPorts } from "./record-review.ts";
import { refRows } from "./ref-rows.ts";
import { reviewHistoryContext } from "./review-context.ts";

export { recordReview };
export function nodeRecordPorts(
  inp: RecordInput,
  o: {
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
    ...h.nodeTailHooks({ adjudicate: inp.adjudicate, validateEvidence: ev }),
    ci: (eff: h.Row) =>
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
        print,
      ),
    implementerRuns: () =>
      h.reviewAuthorRuns(inp.path, inp.record.ref, seen, inp.aliases, { strict: true }),
    fullCoverage: () => h.defer("delta coverage check is not ported"),
    bindCandidate: () => h.defer("staged candidates are not ported"),
    mergeRequest: () => h.defer("--merge-from is not ported"),
    sameTarget: () => h.defer("target recheck is not ported"),
  };
  return {
    realpath: (f) => files.realpath(f),
    makedirs: (d) => mkdirSync(d, { recursive: true }),
    refresh: () => undefined,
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
    decorate: io.decorateLocal,
    admit: () => undefined,
    write: io.reviewWriter(inp.path, assets, { env, skillVersion: h.installedVersion() }),
  };
}
