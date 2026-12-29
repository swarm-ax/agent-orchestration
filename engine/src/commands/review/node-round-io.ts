// #617 B7a P4c: GatePorts over gate-state.ts, target adapter, and local ref_identity decorator.
import { aliasRepo, repoAliases, type Aliases } from "../landing/entry.ts";
import * as forge from "../landing/forge/entry.ts";
import { refShadow } from "../landing/ref-shadow.ts";
import { plainLabel, portedRef, refIdentity } from "../ledger/attempt.ts";
import { instant } from "../ledger/gate-rows.ts";
import {
  GATE_RECORD_WARNING,
  recordGate,
  type Gate,
  type GatePorts,
} from "../ledger/gate-state.ts";
import { AppendFailed } from "../ledger/store.ts";
import * as h from "./node-round-helpers.ts";
import { checkoutGit, nodeTarget } from "./node-round-target.ts";
import { reviewLine, reviewWriter } from "./review-append.ts";

export {
  aliasRepo,
  checkoutGit,
  forge,
  GATE_RECORD_WARNING,
  nodeTarget,
  recordGate,
  repoAliases,
  reviewLine,
  reviewWriter,
};
export type { Aliases, Gate };
const pause = new Int32Array(new SharedArrayBuffer(4));
const sleep = (s: number): void => void Atomics.wait(pause, 0, 0, Math.max(0, s * 1000));
function toMap(r: Record<string, string>, marks: ReturnType<typeof refShadow>) {
  const row = new Map<string, forge.PyJson>(Object.entries(r));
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
function gateLocks(shared?: () => forge.Locks | undefined): GatePorts["locks"] {
  const base = forge.nodeLocks({ sleep });
  if (!shared) return base;
  return {
    lock: <T>(p: string, w: () => T): T => (shared() ?? base).lock(p, w),
    tryLock: <T>(p: string, w: () => T) => (shared() ?? base).tryLock(p, w),
  };
}
export const nodeGatePorts = (
  ledger: string,
  assets: h.RoundAssets,
  env: h.Env,
  cwd: string,
  print: h.Print,
  shadow: () => ReturnType<typeof refShadow> = refShadow,
  shared?: () => forge.Locks | undefined,
): GatePorts => ({
  files: gateFiles(cwd),
  locks: gateLocks(shared),
  ledger,
  print,
  clock: { monotonic: () => performance.now() / 1000, sleep },
  append: (row, comp) => {
    try {
      const lk = shared?.();
      const o = { env, skillVersion: h.installedVersion(), ...(lk ? { locks: lk } : {}) };
      const w = reviewWriter(ledger, assets, { ...o });
      const marks = shadow();
      const held = w(toMap(row, marks), () => undefined, undefined, comp && toMap(comp, marks));
      if (held !== undefined) throw new AppendFailed(`gate append held: ${held}`);
    } catch (error) {
      if (error instanceof AppendFailed) throw error;
      if (error instanceof h.Defer || h.deferralReason(error) !== undefined)
        throw new AppendFailed((error as Error).message, { cause: error });
      throw error;
    }
  },
});
export function portedLocalRef(rawRef: unknown, clean: string): string | undefined {
  const raw = h.isStr(rawRef) ? rawRef : clean;
  if (raw !== "" && !h.CTRL.test(raw) && (portedRef(raw) || plainLabel(raw, clean))) return raw;
  return undefined;
}
export function decorateLocal(
  row: h.Row,
  rawRef?: unknown,
  identity?: h.Row,
  shadow?: readonly unknown[],
): h.Row {
  const [label, repo] = [row.ref, row.repo];
  if (h.isTelemetry(row.event) || row.component === "skill:agent-orchestration") return row;
  const extra = shadow && shadow.length > 0 ? { ref_shadow: [...shadow] } : {};
  // Python's decorate adds ref_shadow to an inherited identity too.
  if (Object.hasOwn(row, "ref_identity"))
    return h.isStr(label) && label !== "" ? { ...row, ...extra } : row;
  if (!h.isStr(label) || !h.isStr(repo)) return row;
  if (identity)
    return {
      ...row,
      ref_identity: identity.kind === "local" ? { ...identity, namespace: repo } : identity,
      ...extra,
    };
  const id = portedLocalRef(rawRef, label);
  return id !== undefined
    ? { ...row, ref_identity: refIdentity(repo, id), ...extra }
    : h.defer("non-local ref_identity needs Python");
}
