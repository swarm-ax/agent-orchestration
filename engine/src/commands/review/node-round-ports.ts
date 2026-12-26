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
  readonly env: h.Env;
  readonly cwd: string;
  readonly print: h.Print;
  readonly warn?: h.Print;
}
export function nodeRoundPorts(a: h.Row, opts: NodeRoundOptions): ad.RoundPorts<io.Gate> {
  const { env, cwd, print } = opts;
  const alias = (assets: h.RoundAssets["map"]) => {
    const aliases = io.repoAliases(assets);
    return (name: string) => io.aliasRepo(name, aliases) ?? name;
  };
  const selected = h.named(a.selection) !== undefined;
  const explicit = h.named(a.repo)?.trim();
  const checkoutRepo = (root: string, canonical: ReturnType<typeof alias>) =>
    selected
      ? ad.reviewCheckoutRepo({ cwd: root, env }, canonical)
      : ad.repoOf("", { cwd: root, env }, canonical);
  const ledgerFor = (ap: string) => join(dirname(resolve(cwd, ap)), "ledger.jsonl");
  const explicitAssets = h.named(a.assets);
  const ap = () => explicitAssets ?? assetsPath(env, env.HOME ?? "");
  const ledgerPath = h.named(a.ledger);
  const ledger = () => ledgerPath ?? ledgerFor(ap());
  let last: h.RoundAssets = { map: new Map(), text: "" };
  return {
    print,
    home: env.HOME,
    defaultAssets: ap,
    defaultLedger: ledgerFor,
    isDir: (p) => statSync(p, { throwIfNoEntry: false })?.isDirectory() === true,
    defaultRepoDir: () => h.wrapDefer(() => ad.toplevel({ cwd, env }) ?? cwd),
    compatibility: (root) => (h.deferUnsupportedFlags(a), ad.compatibility(root)),
    assets: (p) => (last = h.readAssetsFile(p)),
    target: (root, s, out) => io.nodeTarget(a, root, s, env, out ?? print),
    range: ad.checkoutRange(env),
    logRepo: (root, s) =>
      h.wrapDefer(() => {
        const canonical = alias(s.map);
        if (selected)
          return explicit === undefined ? checkoutRepo(root, canonical) : canonical(explicit);
        return ad.repoOf(typeof a.repo === "string" ? a.repo : "", { cwd: root, env }, canonical);
      }),
    checkoutRepo: (root, s) => h.wrapDefer(() => checkoutRepo(root, alias(s.map))),
    admissionHold: (repo, path) => {
      const raw = h.isStr(a.ref) ? a.ref : "";
      if (raw.trim() === "") return undefined;
      const clean = ad.cleanRef(raw.trim());
      const repoOf = alias(last.map);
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
    checkoutRef: (root, ref) => ad.reviewCheckoutRef(io.checkoutGit({ cwd: root, env }), ref),
    fixCommand: (spec) => ad.reviewFixCommand(a, spec),
    record: (input, ctx) => {
      const repo = typeof input.record.repo === "string" ? input.record.repo : "";
      const rp = nodeRecordPorts(input, {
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
    lineage: ad.roundLineage(env, () => Date.now(), opts.warn ?? (() => undefined), {
      ...(ledgerPath === undefined ? {} : { ledgerPath }),
      ...(explicitAssets === undefined ? {} : { assetsPath: explicitAssets }),
      cwd,
    }),
    selection: (_args, root) => ({
      ap: ap(),
      ledger: ledger(),
      assets: () => (last = h.readAssetsFile(ap())).map,
      now: () => io.parseStamp(h.nowIso(a.now)).micros,
      identity: () => false,
      matchesRepo: (boundRepo, receiptRepo, assets) =>
        h.wrapDefer(() => {
          const canonical = alias(assets);
          const repo = canonical(boundRepo);
          return (
            repo === canonical(receiptRepo) &&
            (explicit === undefined || repo === canonical(explicit)) &&
            repo === checkoutRepo(root, canonical)
          );
        }),
    }),
  };
}
