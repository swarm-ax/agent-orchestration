import { isDeepStrictEqual } from "node:util";

import { isWriteGuardOutput } from "../write-guard.ts";
import type { Binds } from "./box.ts";
import { compareCall, type Side } from "./compare.ts";
import { addIds, found, named } from "./ids.ts";
import { Normalizer, type Window } from "./normalize.ts";
import { snapshot, touched } from "./tree.ts";

export type ExpectedClass = "pass" | "hold" | "defer";
export type CaseSetup = {
  config?: Record<string, string>;
  state?: Record<string, string>;
  git?: boolean;
  env?: Record<string, string>;
  gh?: string;
};
export type TwinCase = {
  name: string;
  expected: ExpectedClass;
  setup?: CaseSetup;
  argv: readonly string[];
};
export type RunOutcome = Side & {
  started: boolean;
  deferred: boolean;
  deferReason?: string | undefined;
  touched: readonly string[];
  ledgerAdded: readonly string[];
  forgeCalls: readonly (readonly string[])[];
};
export type RunPair = readonly [RunOutcome, RunOutcome];
export { snapshot, touched };

export const parseForgeLog = (text: string): string[][] => {
  if (!text) return [];
  return text
    .split("\0\0")
    .flatMap((r) => (r === "CALL" ? [[]] : r.startsWith("CALL\0") ? [r.slice(5).split("\0")] : []));
};

export function seedIds(
  root: string,
  texts: readonly string[],
  cwd: string,
  views: Binds[],
): Set<string> {
  const [ids, tree] = [new Set<string>(), snapshot(root)];
  addIds(ids, root, tree, [...tree.keys()]);
  const shown = named(texts, cwd, views);
  if (shown !== undefined) for (const id of found(shown)) ids.add(id);
  return ids;
}

type Defer = { deferred: boolean; deferReason?: string | undefined };
export function detectDefer(exit: number, out: string, err: string, marked: boolean): Defer {
  if (isWriteGuardOutput(err)) return { deferred: true, deferReason: "write-guard" };
  if (marked) return { deferred: true, deferReason: "invoked python bridge" };
  const m = /^error: (.*)\naction: this orch [^\n]* call is not ported/mu.exec(err);
  if (m !== null) return { deferred: true, deferReason: m[1] };
  if (err.includes("error: TypeScript did not answer the command"))
    return { deferred: true, deferReason: "no ts answer" };
  if (exit === 97 && !out && !err) return { deferred: true, deferReason: "stub orch.py (97)" };
  return { deferred: false };
}

export function diffOutcome(
  py: RunOutcome,
  eng: RunOutcome,
  win: Window | null,
  ids: ReadonlySet<string>,
  keepKey: boolean,
): string[] {
  const diffs: string[] = isDeepStrictEqual(eng.forgeCalls, py.forgeCalls)
    ? []
    : [`forge calls ${JSON.stringify(eng.forgeCalls)} != ${JSON.stringify(py.forgeCalls)}`];
  const [pyN, engN] = [new Normalizer(win, ids), new Normalizer(win, ids)];
  const parse = (l: string, n: Normalizer): unknown => {
    const s = n.text(l);
    try {
      const o = JSON.parse(s) as Record<string, unknown>;
      const k = o.idempotency_key;
      if (!keepKey && typeof k === "string" && /^[0-9a-f]{32}$/u.test(k))
        o.idempotency_key = "<key32>";
      return o;
    } catch {
      return s;
    }
  };
  const ledgerOk = isDeepStrictEqual(
    eng.ledgerAdded.map((l) => parse(l, engN)),
    py.ledgerAdded.map((l) => parse(l, pyN)),
  );
  if (!ledgerOk)
    diffs.push(
      `ledger rows ${JSON.stringify(eng.ledgerAdded)} != ${JSON.stringify(py.ledgerAdded)}`,
    );
  for (const d of compareCall(py, eng, win, ids)) {
    if (d.where === "exit") diffs.push(`exit ${eng.exit} (python: ${py.exit})`);
    else if (d.where !== "tree")
      diffs.push(
        `${d.where} line ${d.line}: ${JSON.stringify(eng[d.where].split("\n")[d.line - 1] ?? "")}`,
      );
    else if (!(d.path === "config/ledger.jsonl" && d.what === "content" && ledgerOk))
      diffs.push(`file ${d.path}: ${d.what}${d.line === undefined ? "" : ` line ${d.line}`}`);
  }
  return diffs;
}

const deferWrote = (o: RunOutcome): string =>
  [
    o.deferReason === "write-guard" ? "write-guard" : "",
    o.touched.length > 0 ? `files=${o.touched.join(",")}` : "",
    o.ledgerAdded.length > 0 ? `ledger=+${o.ledgerAdded.length}` : "",
    o.forgeCalls.length > 0 ? `forge=${o.forgeCalls.length}` : "",
  ]
    .filter(Boolean)
    .join(", ");

export function evaluateCase(
  row: TwinCase,
  py: RunPair,
  base: RunPair,
  cand: RunPair,
  win: Window | null,
  ids: ReadonlySet<string>,
  keepKey: boolean,
): string | undefined {
  if (row.expected === "pass" && py[0].exit !== 0)
    return `expected pass, Python held (${py[0].exit})`;
  if (row.expected === "hold" && py[0].exit === 0) return "expected hold, Python accepted (0)";
  const check = (p: 0 | 1): string | undefined => {
    const [tag, pyO, bO, cO] = [p === 1 ? "retry: " : "", py[p], base[p], cand[p]];
    if (!pyO.started) return `${tag}python did not start`;
    if (cO.deferred) {
      const w = deferWrote(cO);
      if (w !== "") return `${p === 1 ? "retry " : ""}deferral wrote: ${w}`;
      if (row.expected === "defer") return undefined;
    } else if (row.expected === "defer") return `${tag}expected defer, exited ${cO.exit}`;
    if (pyO.exit !== 0 && !cO.deferred && cO.exit === 0)
      return `${tag}candidate accepted (exit 0) what Python holds (exit ${pyO.exit})`;
    const baseOk = !bO.deferred && diffOutcome(pyO, bO, win, ids, keepKey).length === 0;
    if (cO.deferred)
      return `${tag}valid answer lost: ${baseOk ? "base and Python" : "Python"} answered (${pyO.exit}), candidate deferred (${cO.deferReason ?? "deferred"})`;
    const diffs = diffOutcome(pyO, cO, win, ids, keepKey);
    return diffs.length > 0
      ? `${tag}${baseOk ? "valid answer lost: " : "differs from Python: "}${diffs.join("; ")}`
      : undefined;
  };
  return check(0) ?? check(1);
}
