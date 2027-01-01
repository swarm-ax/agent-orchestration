// #617 B7a P4c: real RoundPorts<Gate> factory wired to Node adapters, gate-state.ts, and retired identity.
import { existsSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

import { repoKey } from "../landing/identity.ts";
import { harnessView } from "./caller-view.ts";
import { nodeRecordPorts, runNodeRecord } from "./node-record-ports.ts";
import * as ad from "./node-round-adapters.ts";
import * as h from "./node-round-helpers.ts";
import * as io from "./node-round-io.ts";
import { checkoutDiagnostics } from "./policy-diagnostics.ts";
import { attachIdentityEnv } from "./review-identity.ts";

export { nodeGatePorts, nodeTarget } from "./node-round-io.ts";
export { nodeRecordPorts, runNodeRecord };
export { nowIso } from "./node-round-helpers.ts";
export interface NodeRoundOptions {
  readonly onReviewWrite?: (repo: string) => void;
  readonly lockBudget?: import("./reviews-lock.ts").ReviewsLockBudget;
  readonly admission?: import("./round-admission.ts").Admission;
  readonly env: h.Env;
  readonly cwd: string;
  readonly print: h.Print;
  readonly warn?: h.Print;
  readonly precheckLand?: ad.RoundPorts<io.Gate>["precheckLand"];
  readonly landCheck?: ad.RoundPorts<io.Gate>["landCheck"];
}
export function nodeRoundPorts(
  a: h.Row,
  opts: NodeRoundOptions,
  checkFlags = h.deferUnsupportedFlags,
): ad.RoundPorts<io.Gate> {
  const { env, cwd, print, admission } = opts;
  attachIdentityEnv(a, env);
  const alias = (s: h.RoundAssets) => (n: string) => io.aliasRepo(n, io.repoAliases(s.map)) ?? n;
  const selected = h.named(a.selection) !== undefined;
  // `_checkout_policy_warnings`: the target does not repeat what the checkout printed.
  const warned = new Set<string>();
  const unwarned = (out: h.Print) => (line: string) => {
    if (!warned.has(line)) out(line);
  };
  // A selected round logs the identity established by the binding check.
  let boundRepo: string | undefined;
  const ledgerFor = (ap: string) => join(dirname(resolve(cwd, ap)), "ledger.jsonl");
  const explicitAssets = h.named(a.assets);
  const ap = () => explicitAssets ?? ad.assetsPath(env, env.HOME ?? "");
  let models: ad.Catalog | undefined;
  const catalog = () => (models ??= ad.loadTextCatalog(ad.catalogFile(a.catalog), ap()));
  const ledgerPath = h.named(a.ledger);
  const ledger = () => ledgerPath ?? ledgerFor(ap());
  const gatePorts = (path: string) =>
    io.nodeGatePorts(
      path,
      last,
      env,
      cwd,
      print,
      a.dirty === true ? admission?.differences : undefined,
    );
  let last: h.RoundAssets = { map: new Map(), text: "" };
  let lastGateReason: string | undefined;
  const recordGateSafe = (
    gates: ReturnType<typeof io.nodeGatePorts>,
    data: io.Gate,
    hold: Parameters<typeof io.recordGate>[2],
  ) => {
    try {
      io.recordGate(gates, data, hold);
    } catch (error) {
      if (!(error instanceof h.Defer) && h.deferralReason(error) === undefined) throw error;
      gates.print(io.GATE_RECORD_WARNING);
    }
  };
  // Admission's assets have their own layout: copy them on both runtimes.
  const read = (path: string, trackDecimals: boolean): h.RoundAssets => {
    const held = admission?.assets;
    const raw =
      held === undefined
        ? h.readAssetsFile(path, trackDecimals)
        : { map: held.map, text: held.text };
    ad.requireTextAssets(raw.map);
    return harnessView(raw, env, a);
  };
  return {
    print,
    home: env.HOME,
    catalog,
    defaultAssets: ap,
    defaultLedger: ledgerFor,
    isDir: (p) => statSync(p, { throwIfNoEntry: false })?.isDirectory() === true,
    defaultRepoDir: () => admission?.root ?? h.wrapDefer(() => ad.toplevel({ cwd, env }) ?? cwd),
    compatibility: (root, out) => {
      checkFlags(a);
      const { warnings, hold } = checkoutDiagnostics(root, env);
      for (const line of warnings.map((text) => `warning: ${text}`)) {
        unwarned(out)(line);
        warned.add(line);
      }
      return hold ?? undefined;
    },
    assets: (p) => (last = read(p, false)),
    target: (root, s, out) =>
      io.nodeTarget(a, root, s, env, unwarned(out ?? print), admission?.git),
    range: ad.checkoutRange(env),
    logRepo: (root, s) =>
      selected
        ? boundRepo
        : h.wrapDefer(
            () =>
              admission?.heldRepo ??
              (h.isStr(a.repo)
                ? alias(s)(repoKey(a.repo))
                : ad.reviewCheckoutRepo({ cwd: root, env }, io.repoAliases(s.map), root)),
          ),
    checkoutRepo: (root, s) =>
      selected
        ? boundRepo
        : h.wrapDefer(() => ad.reviewCheckoutRepo({ cwd: root, env }, io.repoAliases(s.map), root)),
    admissionHold: (repo, path, held) => {
      if (admission) return admission.admissionHold(repo, print, held);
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
          if (!h.isStr(rRepo) || repoOf(rRepo) !== repo) {
            const other = ad.isolatedProject(row, raw);
            const names = () => {
              const root = resolve(cwd, h.named(a.repo_dir) ?? ".");
              return ad.declaredNames(root, io.checkoutGit({ cwd: root, env }));
            };
            if (ad.disjointFrom(other, repo, io.repoAliases(last.map), names)) continue;
            h.defer("cross-project ref requires Python admission");
          }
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
    hold: (gate, reason) => {
      lastGateReason = reason;
      recordGateSafe(gatePorts(ledger()), gate, { reason });
    },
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
        catalog,
        assets: ctx.assets,
        env,
        cwd,
        print,
        heldPrint: ctx.print,
        retry: ctx.retry,
      });
      return runNodeRecord(
        input,
        ctx.lineageStart === undefined
          ? rp
          : { ...rp, cap: { ...rp.cap, lineageStart: ctx.lineageStart } },
      );
    },
    reportStore: ad.evidenceStore({ path: env.PATH }),
    finish: (input, gate, retries, out) => {
      const gates = gatePorts(input.path);
      const g = (inputs: unknown, manual?: string) => ({
        ...gate,
        inputs: () => io.forge.toPy(inputs as never),
        manual,
      });
      return ad.finishRecording(
        { ...input, bundle: () => undefined },
        {
          print: out.print,
          write: out.write,
          fixRetry: retries.fixRetry,
          observe: () => undefined,
          hold: (reason, inputs) => {
            lastGateReason = reason;
            recordGateSafe(gates, g(inputs), { reason });
          },
          passed: (inputs, manual) => {
            lastGateReason = undefined;
            recordGateSafe(gates, g(inputs, manual), null);
          },
        },
      );
    },
    gateLastReason: () => lastGateReason,
    precheckLand: (ctx) => {
      // A round without an identity first reads the catalog in land-check, after its row.
      if (existsSync(ad.catalogFile(a.catalog))) catalog();
      opts.precheckLand?.(ctx);
    },
    ...(opts.landCheck === undefined ? {} : { landCheck: opts.landCheck }),
    lineage: ad.roundLineage(env, () => Date.now(), opts.warn ?? (() => undefined), {
      ...(ledgerPath === undefined ? {} : { ledgerPath }),
      ...(explicitAssets === undefined ? {} : { assetsPath: explicitAssets }),
      cwd,
    }),
    selection: (_args, root) => ({
      ap: ap(),
      ledger: ledger(),
      assets: () => (last = read(ap(), true)).map,
      now: () => io.parseStamp(h.nowIso(a.now)).micros,
      identity: () => false,
      matchesRepo: (binding, receipt, assets) =>
        h.wrapDefer(() => {
          const aliases = io.repoAliases(assets);
          const checkout = ad.reviewCheckoutRepo({ cwd: root, env }, aliases, root);
          const explicit = h.named(a.repo)?.trim();
          const matches =
            checkout !== undefined &&
            checkout === io.aliasRepo(binding, aliases) &&
            checkout === io.aliasRepo(receipt, aliases) &&
            (explicit === undefined || checkout === io.aliasRepo(repoKey(explicit), aliases));
          boundRepo = matches ? checkout : undefined;
          return matches;
        }),
    }),
  };
}
