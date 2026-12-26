// #617 B7a P4c: GatePorts over gate-state.ts, target adapter, and local ref_identity decorator.
import { checkoutGit } from "../../review-pack/hermetic-git.ts";
import { aliasRepo, gatherTarget, repoAliases, type Aliases } from "../landing/entry.ts";
import * as forge from "../landing/forge/entry.ts";
import { plainLabel, portedRef, refIdentity } from "../ledger/attempt.ts";
import { instant } from "../ledger/gate-rows.ts";
import { recordGate, type Gate, type GatePorts } from "../ledger/gate-state.ts";
import { AppendFailed } from "../ledger/store.ts";
import * as h from "./node-round-helpers.ts";
import { reviewLine, reviewWriter } from "./review-append.ts";
import type { RoundTarget } from "./round-inputs.ts";

export { aliasRepo, checkoutGit, forge, recordGate, repoAliases, reviewLine, reviewWriter };
export type { Aliases, Gate };
const pause = new Int32Array(new SharedArrayBuffer(4));
const sleep = (s: number): void => void Atomics.wait(pause, 0, 0, Math.max(0, s * 1000));
const toMap = (r: Record<string, string>) =>
  new Map<string, forge.PyJson>(Object.entries(r)) as unknown as h.Row;
export const parseStamp = (iso: string): { stamp: string; micros: number } => {
  const p = h.wrapDefer(() => instant(iso));
  return p ? { stamp: iso, micros: p.micros } : h.defer("cannot parse gate timestamp");
};
export const nodeGatePorts = (
  ledger: string,
  assets: h.RoundAssets,
  env: h.Env,
  cwd: string,
  print: h.Print,
): GatePorts => ({
  files: forge.nodeStateFiles(cwd),
  locks: forge.nodeLocks({ sleep }),
  ledger,
  print,
  clock: { monotonic: () => performance.now() / 1000, sleep },
  append: (row, comp) => {
    try {
      const w = reviewWriter(ledger, assets, { env, skillVersion: h.installedVersion() });
      const held = w(toMap(row), () => undefined, undefined, comp && toMap(comp));
      if (held !== undefined) throw new AppendFailed(`gate append held: ${held}`);
    } catch (error) {
      if (error instanceof AppendFailed) throw error;
      if (error instanceof h.Defer || h.deferralReason(error) !== undefined)
        throw new AppendFailed((error as Error).message, { cause: error });
      throw error;
    }
  },
});
export function nodeTarget(
  a: h.Row,
  root: string,
  s: h.RoundAssets,
  env: h.Env,
  emit: h.Print,
): RoundTarget {
  if (h.isSet(a.forge_state)) h.defer("--forge-state is not ported");
  const git = checkoutGit({ cwd: root, env });
  const net = (_x: string): never => h.defer("target tip requires network or unported policy");
  const ports = {
    lsRemote: (_r: string): string | null => net(_r),
    forgeRemotes: (r: string, n: readonly string[]): string[] =>
      forge.checkoutForgeRemotes(git, r, n),
    readState: (_p: string): unknown => net(_p),
    tipPolicy: (_t: string): null => net(_t),
  };
  const t = gatherTarget({
    git,
    root,
    a,
    assets: s.map,
    state: null,
    snapshotTip: net,
    ports,
  });
  for (const w of t.warnings) emit(`warning: ${w}`);
  if (t.rangeError !== "")
    emit(`warning: target policy unused: ${t.rangeError}, so the checkout policy applies`);
  else if (t.error !== "")
    emit("warning: the target policy is invalid, so the checkout policy applies");
  return {
    reviewable: t.fresh && t.error === "" && t.rangeError === "",
    policy: t.policy,
    skillHold: t.skillHold ?? undefined,
    tip: t.tip ?? undefined,
  };
}
export interface ForgeCtx {
  readonly cwd: string;
  readonly env: h.Env;
  readonly named: boolean;
}
export const forgeCtxOf = (a: h.Row, cwd: string, env: h.Env): ForgeCtx => ({
  cwd,
  env,
  named: !h.isSet(a.repo_dir) && (h.isSet(a.repo) || h.isSet(a.repo_name)),
});
export function portedForgeRef(
  raw: string,
  pyStrip: (s: string) => string = (s) => s,
): h.ForgeRef | undefined {
  if (h.CTRL.test(raw)) return undefined;
  const trimmed = pyStrip(raw);
  const parsed = h.forgeRef(trimmed);
  if (parsed === undefined || parsed.route !== undefined) return undefined;
  const path = trimmed.slice(0, trimmed.indexOf("#"));
  if (path.endsWith(".git")) return undefined;
  const slash = path.indexOf("/");
  const host = slash < 0 ? "" : path.slice(0, slash);
  if ((host.includes(".") || host.toLowerCase() === "localhost") && host !== host.toLowerCase())
    return undefined;
  return parsed;
}
export function portedLocalRef(rawRef: unknown, clean: string): string | undefined {
  const raw = h.isStr(rawRef) ? rawRef : clean;
  if (raw !== "" && !h.CTRL.test(raw) && (portedRef(raw) || plainLabel(raw, clean))) return raw;
  return undefined;
}
export function deferUnsupportedRef(
  a: h.Row,
  pyClean: (s: string) => string | null,
  pyStrip: (s: string) => string,
  precheck?: { readonly env: h.Env; readonly ap: () => string; readonly root?: string },
): void {
  if (!h.isStr(a.ref) || pyStrip(a.ref) === "") return;
  const raw = a.ref;
  const clean = pyClean(pyStrip(raw));
  if (clean === null) return h.defer("the ref has no ledger key");
  const isLocal = portedLocalRef(raw, clean) !== undefined;
  const parsedForge = isLocal ? undefined : portedForgeRef(raw, pyStrip);
  if (!isLocal && parsedForge === undefined) return h.defer("non-local ref_identity needs Python");
  if (parsedForge !== undefined && !h.isSet(a.repo_dir))
    return h.defer("forge ref without --repo-dir needs Python");
  if (parsedForge !== undefined && a.full === true)
    return h.defer("--full forge ref advisory needs Python");
  if (precheck !== undefined && parsedForge !== undefined) {
    // Validate alias closure and fetch remotes before any adapter port runs (F2a/F2b).
    repoAliases(h.readAssetsFile(precheck.ap()).map);
    if (precheck.root !== undefined)
      h.fetchedRepositories({ cwd: precheck.root, env: precheck.env });
  }
}
export function decorateLocal(
  row: h.Row,
  rawRef?: unknown,
  ctx?: ForgeCtx,
  pyStrip: (s: string) => string = (s) => s,
): h.Row {
  const [label, repo] = [row.ref, row.repo];
  if (
    row.event === "gate" ||
    row.component === "skill:agent-orchestration" ||
    Object.hasOwn(row, "ref_identity")
  )
    return row;
  if (!h.isStr(label) || !h.isStr(repo)) return row;
  const id = portedLocalRef(rawRef, label);
  if (id !== undefined) return { ...row, ref_identity: refIdentity(repo, id) };
  const raw = h.isStr(rawRef) ? rawRef : label;
  const parsed = ctx === undefined ? undefined : portedForgeRef(raw, pyStrip);
  if (parsed === undefined || ctx === undefined)
    return h.defer("non-local ref_identity needs Python");
  const fetched = h.fetchedRepositories({ cwd: ctx.cwd, env: ctx.env });
  return { ...row, ref_identity: h.forgeIdentity(parsed, fetched, ctx.named) };
}
