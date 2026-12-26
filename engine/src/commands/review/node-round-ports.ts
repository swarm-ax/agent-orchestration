// #617 B7a P4c: real RoundPorts<Gate> factory wired to Node adapters, gate-state.ts, and retired identity.
import { statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

import { assetsPath } from "../../core/entry.ts";
import { nodeRecordPorts, runNodeRecord } from "./node-record-ports.ts";
import * as ad from "./node-round-adapters.ts";
import * as h from "./node-round-helpers.ts";
import * as io from "./node-round-io.ts";

export { nodeGatePorts, nodeTarget } from "./node-round-io.ts";
export { nodeRecordPorts, runNodeRecord };
export { nowIso, reportStorePossible } from "./node-round-helpers.ts";
export interface NodeRoundOptions {
  readonly admission?: import("./round-admission.ts").Admission;
  readonly env: h.Env;
  readonly cwd: string;
  readonly print: h.Print;
  readonly warn?: h.Print;
}
export function nodeRoundPorts(a: h.Row, opts: NodeRoundOptions): ad.RoundPorts<io.Gate> {
  const { env, cwd, print, admission } = opts;
  const alias = (s: h.RoundAssets) => (n: string) => io.aliasRepo(n, io.repoAliases(s.map)) ?? n;
  const ledgerFor = (ap: string) => join(dirname(resolve(cwd, ap)), "ledger.jsonl");
  const ap = () => h.named(a.assets) ?? assetsPath(env, env.HOME ?? "");
  const ledger = () => h.named(a.ledger) ?? ledgerFor(ap());
  let last: h.RoundAssets = { map: new Map(), text: "" };
  return {
    print,
    home: env.HOME,
    defaultAssets: ap,
    defaultLedger: ledgerFor,
    isDir: (p) => statSync(p, { throwIfNoEntry: false })?.isDirectory() === true,
    defaultRepoDir: () => admission?.root ?? h.wrapDefer(() => ad.toplevel({ cwd, env }) ?? cwd),
    compatibility: (root) => (h.deferUnsupportedFlags(a), ad.compatibility(root)),
    assets: (p) => (last = admission?.assets ?? h.readAssetsFile(p)),
    target: (root, s, out) => io.nodeTarget(a, root, s, env, out ?? print, admission?.git),
    range: ad.checkoutRange(env),
    logRepo: (root, s) =>
      h.wrapDefer(() =>
        ad.repoOf(typeof a.repo === "string" ? a.repo : "", { cwd: root, env }, alias(s)),
      ),
    checkoutRepo: (root, s) => h.wrapDefer(() => ad.repoOf("", { cwd: root, env }, alias(s))),
    admissionHold: (repo, path) => {
      if (admission) return admission.admissionHold(repo);
      const raw = h.isStr(a.ref) ? a.ref : "";
      if (raw.trim() === "") return undefined;
      const clean = ad.cleanRef(raw.trim());
      const repoOf = alias(last);
      try {
        for (const [, row] of ad.reviewEntries(path, {
          events: [
            "review-round",
            "self-review",
            "review-cap",
            "select",
            "complete",
            "scope",
            "escalate",
          ],
          strict: true,
          validate: true,
        })) {
          if (clean === null || row.get("ref") !== clean) continue;
          const rRepo = row.get("repo");
          if (!h.isStr(rRepo) || repoOf(rRepo) !== repo)
            h.defer("cross-project ref requires Python admission");
          const id = row.get("ref_identity");
          if (id instanceof Map) {
            if (id.get("kind") === "local" && id.get("local_id") !== raw)
              h.defer("ref_identity collision needs Python");
          } else if (raw !== clean) h.defer("legacy ref collision needs Python");
        }
        return undefined;
      } catch (error) {
        if (error instanceof ad.MalformedRowError) return `hold review; ${error.message}`;
        if (error instanceof ad.LedgerAccessError)
          return "hold review; restore access to the review ledger and repeat the command";
        throw error;
      }
    },
    now: () => h.nowIso(a.now),
    gate: (repo, now) => ({
      gate: "review-round",
      label: typeof a.ref === "string" ? a.ref : null,
      repo: () => repo,
      now: () => io.parseStamp(now),
      inputs: () => new Map(),
      retryAfter: null,
      grants: new Map(),
    }),
    hold: (gate, reason) =>
      io.recordGate(io.nodeGatePorts(ledger(), last, env, cwd, print), gate, { reason }),
    projectOptions: ad.projectOptions,
    reviewOptions: ad.reviewOptions,
    checkoutRef: (root, ref) =>
      h.named(admission?.label) ?? ad.reviewCheckoutRef(io.checkoutGit({ cwd: root, env }), ref),
    fixCommand: (spec) => ad.reviewFixCommand(a, spec),
    record: (input, ctx) => {
      const repo = typeof input.record.repo === "string" ? input.record.repo : "";
      const rp = nodeRecordPorts(input, {
        ...opts,
        a,
        repoDir: ctx.repoDir,
        repo,
        assets: ctx.assets,
        env,
        cwd,
        print,
        retry: ctx.retry,
      });
      return runNodeRecord(
        input,
        ctx.lineageStart === undefined
          ? rp
          : { ...rp, cap: { ...rp.cap, lineageStart: ctx.lineageStart } },
      );
    },
    reportStore: (s) => h.reportStorePossible(s, env),
    finish: (input, gate, retries, out) => {
      const gates = io.nodeGatePorts(input.path, last, env, cwd, print);
      const g = (inputs: unknown, manual?: string) => ({
        ...gate,
        inputs: () => io.forge.toPy(inputs as never),
        ...(manual === undefined ? {} : { manual }),
      });
      return ad.finishRecording(
        { ...input, bundle: () => undefined },
        {
          print: out.print,
          write: out.write,
          fixRetry: retries.fixRetry,
          observe: () => undefined,
          hold: (reason, inputs) => io.recordGate(gates, g(inputs), { reason }),
          passed: (inputs, manual) => io.recordGate(gates, g(inputs, manual), null),
        },
      );
    },
    lineage: ad.roundLineage(env, () => Date.now(), opts.warn ?? (() => undefined)),
    selection: () => ({
      ap: ap(),
      ledger: ledger(),
      assets: () => (last = admission?.assets ?? h.readAssetsFile(ap())).map,
      now: () => io.parseStamp(h.nowIso(a.now)).micros,
      identity: () => false,
    }),
  };
}
