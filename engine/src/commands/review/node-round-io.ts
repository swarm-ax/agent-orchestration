// #617 B7a P4c: GatePorts over gate-state.ts, target adapter, and local ref_identity decorator.
import { checkoutGit } from "../../review-pack/hermetic-git.ts";
import { aliasRepo, gatherTarget, repoAliases, type Aliases } from "../landing/entry.ts";
import * as forge from "../landing/forge/entry.ts";
import { refShadow } from "../landing/ref-shadow.ts";
import { plainLabel, portedRef, refIdentity } from "../ledger/attempt.ts";
import { instant } from "../ledger/gate-rows.ts";
import { recordGate, type Gate, type GatePorts } from "../ledger/gate-state.ts";
import { AppendFailed } from "../ledger/store.ts";
import * as h from "./node-round-helpers.ts";
import { reviewLine, reviewWriter } from "./review-append.ts";

export { aliasRepo, checkoutGit, forge, recordGate, repoAliases, reviewLine, reviewWriter };
export type { Aliases, Gate };
const pause = new Int32Array(new SharedArrayBuffer(4));
const sleep = (s: number): void => void Atomics.wait(pause, 0, 0, Math.max(0, s * 1000));
function toMap(r: Record<string, string>) {
  const row = new Map<string, forge.PyJson>(Object.entries(r));
  const marks = refShadow();
  if (marks.length > 0 && r["ref"] !== undefined) {
    const shadow: forge.PyJson[] = marks.map(
      (mark): forge.PyJson =>
        new Map<string, forge.PyJson>([
          ["reader", mark.reader],
          ["current", mark.current],
          ["shadow", mark.shadow],
        ]),
    );
    row.set("ref_shadow", shadow);
  }
  return row as unknown as h.Row;
}
export const parseStamp = (iso: string): { stamp: string; micros: number } => {
  const p = h.wrapDefer(() => instant(iso));
  return p ? { stamp: iso, micros: p.micros } : h.defer("cannot parse gate timestamp");
};
function gateFiles(cwd: string): GatePorts["files"] {
  const files = forge.nodeStateFiles(cwd);
  return {
    atomicText: (path, text) => files.atomicText(path, text),
    unlink: (path) => files.unlink(path),
    exists: (path) => files.exists(path),
    realpath: (path) => files.realpath(path),
    makedirs: (path) => files.makedirs(path),
  };
}
export const nodeGatePorts = (
  ledger: string,
  assets: h.RoundAssets,
  env: h.Env,
  cwd: string,
  print: h.Print,
): GatePorts => ({
  files: gateFiles(cwd),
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
  cached?: import("./refs.ts").Git,
): import("./round-inputs.ts").RoundTarget {
  if (h.isSet(a.forge_state)) h.defer("--forge-state is not ported");
  const git = cached ?? checkoutGit({ cwd: root, env });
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
  if (t.error.includes("post_cap_fix_review")) h.defer("post_cap_fix_review");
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
export function portedLocalRef(rawRef: unknown, clean: string): string | undefined {
  const raw = h.isStr(rawRef) ? rawRef : clean;
  if (raw !== "" && !h.CTRL.test(raw) && (portedRef(raw) || plainLabel(raw, clean))) return raw;
  return undefined;
}
export function decorateLocal(row: h.Row, rawRef?: unknown, identity?: h.Row): h.Row {
  const [label, repo] = [row.ref, row.repo];
  if (
    h.isTelemetry(row.event) ||
    row.component === "skill:agent-orchestration" ||
    Object.hasOwn(row, "ref_identity")
  )
    return row;
  if (!h.isStr(label) || !h.isStr(repo)) return row;
  if (identity) return { ...row, ref_identity: identity };
  const id = portedLocalRef(rawRef, label);
  return id !== undefined
    ? { ...row, ref_identity: refIdentity(repo, id) }
    : h.defer("non-local ref_identity needs Python");
}
