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
  ledgerPrefixOk: boolean;
  ledgerAdded: readonly string[];
  forgeCalls: readonly (readonly string[])[];
};
export type RunPair = readonly [RunOutcome, RunOutcome];
export { snapshot, touched };

export function parseForgeLog(text: string): string[][] {
  if (!text) return [];
  const one = (r: string) =>
    r === "CALL" ? [[]] : r.startsWith("CALL\0") ? [r.slice(5).split("\0")] : [];
  return text.split("\0\0").flatMap(one);
}

export function seedIds(root: string, texts: string[], cwd: string, views: Binds[]): Set<string> {
  const [ids, tree] = [new Set<string>(), snapshot(root)];
  addIds(ids, root, tree, [...tree.keys()]);
  for (const id of found(named(texts, cwd, views) ?? "")) ids.add(id);
  return ids;
}

type Defer = { deferred: boolean; deferReason?: string | undefined };
export function detectDefer(exit: number, out: string, err: string, marked: boolean): Defer {
  const d = (deferReason: string) => ({ deferred: true, deferReason });
  if (isWriteGuardOutput(err)) return d("write-guard");
  if (marked) return d("invoked python bridge");
  const m = /^error: (.*)\naction: this orch [^\n]* call is not ported/mu.exec(err);
  if (m !== null) return d(m[1] ?? "not ported");
  if (err.includes("error: TypeScript did not answer the command")) return d("no ts answer");
  return exit === 97 && !out && !err ? d("stub orch.py (97)") : { deferred: false };
}

const KEY_RE = /"idempotency_key"(\s*:\s*)"([^"]*)"/gu;
function maskRow(line: string, norm: Normalizer, keepKey: boolean): { text: string; bad?: string } {
  const s = norm.text(line);
  if (keepKey) return { text: s };
  let bad: string | undefined;
  const text = s.replaceAll(KEY_RE, (full, sep: string, val: string) => {
    if (/^[0-9a-f]{32}$/u.test(val) && !/^0{32}$/u.test(val))
      return `"idempotency_key"${sep}"<key32>"`;
    bad = val;
    return full;
  });
  return bad === undefined ? { text } : { text, bad };
}

export function diffOutcome(
  py: RunOutcome,
  eng: RunOutcome,
  win: Window | null,
  ids: ReadonlySet<string>,
  keepKey: boolean,
): string[] {
  const diffs: string[] = [];
  if (!isDeepStrictEqual(eng.forgeCalls, py.forgeCalls))
    diffs.push(`forge calls ${JSON.stringify(eng.forgeCalls)} != ${JSON.stringify(py.forgeCalls)}`);
  const [pyN, engN] = [new Normalizer(win, ids), new Normalizer(win, ids)];
  const pyR = py.ledgerAdded.map((l) => maskRow(l, pyN, keepKey));
  const engR = eng.ledgerAdded.map((l) => maskRow(l, engN, keepKey));
  for (const r of engR)
    if (r.bad !== undefined) diffs.push(`invalid idempotency_key ${JSON.stringify(r.bad)}`);
  const rowsOk = isDeepStrictEqual(
    engR.map((r) => r.text),
    pyR.map((r) => r.text),
  );
  if (!eng.ledgerPrefixOk && py.ledgerPrefixOk) diffs.push("existing ledger rows modified");
  if (!rowsOk)
    diffs.push(
      `ledger rows ${JSON.stringify(eng.ledgerAdded)} != ${JSON.stringify(py.ledgerAdded)}`,
    );
  const ledgerOk = eng.ledgerPrefixOk && py.ledgerPrefixOk && rowsOk;
  for (const d of compareCall(py, eng, win, ids)) {
    if (d.where === "exit") diffs.push(`exit ${eng.exit} (python: ${py.exit})`);
    else if (d.where !== "tree") {
      const line = eng[d.where].split("\n")[d.line - 1] ?? "";
      diffs.push(`${d.where} line ${d.line}: ${JSON.stringify(line)}`);
    } else if (!(d.path === "config/ledger.jsonl" && d.what === "content" && ledgerOk)) {
      const at = d.line === undefined ? "" : ` line ${d.line}`;
      diffs.push(`file ${d.path}: ${d.what}${at}`);
    }
  }
  return diffs;
}

const deferWrote = (o: RunOutcome): string => {
  const f = o.touched.length > 0 ? `files=${o.touched.join(",")}` : "";
  const rows = o.ledgerAdded.filter(Boolean).length || (o.ledgerAdded.length > 0 ? 1 : 0);
  const l = rows > 0 ? `ledger=+${rows}` : "";
  const g = o.forgeCalls.length > 0 ? `forge=${o.forgeCalls.length}` : "";
  return [o.deferReason === "write-guard" ? "write-guard" : "", f, l, g].filter(Boolean).join(", ");
};

export function evaluateCase(
  row: TwinCase,
  py: RunPair,
  base: RunPair,
  cand: RunPair,
  win: Window | null,
  ids: ReadonlySet<string>,
  keepKey: boolean,
): string | undefined {
  const pyLine = (py[0].stderr || py[0].stdout).trim().split("\n")[0] ?? "";
  if (row.expected === "pass" && py[0].exit !== 0)
    return `expected pass, Python held (${py[0].exit})${pyLine ? `: ${pyLine}` : ""}`;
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
    if (cO.deferred) {
      const who = baseOk ? "base and Python" : "Python";
      return `${tag}valid answer lost: ${who} answered (${pyO.exit}), candidate deferred (${cO.deferReason ?? "deferred"})`;
    }
    const diffs = diffOutcome(pyO, cO, win, ids, keepKey);
    const kind = baseOk ? "valid answer lost: " : "differs from Python: ";
    return diffs.length > 0 ? `${tag}${kind}${diffs.join("; ")}` : undefined;
  };
  return check(0) ?? check(1);
}
