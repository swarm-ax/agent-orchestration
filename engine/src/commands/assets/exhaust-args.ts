import { shellQuote } from "../../commands-dispatch/pycompat.ts";
import { deferNow } from "../shared/result.ts";

export type ExhaustArgs = { p: string; m: string; vals: Map<string, string> };

const VF = new Set("--run-id --ledger --repo --assets --group --model --ref --now".split(" "));
const DF = new Set(
  "--idempotency-key --catalog --self --schedule --coordination --complexity --risk --available --role --implementer --ui --below-tier --full --help -h".split(
    " ",
  ),
);
const BAD_EMPTY = new Set(["--group", "--run-id", "--model"]);

function parseFlag(
  argv: readonly string[],
  i: number,
  t: string,
  vals: Map<string, string>,
): number {
  const eq = t.indexOf("=");
  const k = eq >= 0 ? t.slice(0, eq) : t;
  if (DF.has(k)) deferNow(`arg ${k}`);
  if (!VF.has(k)) return t.startsWith("-") ? deferNow(`flag ${t}`) : -1;
  const v = eq >= 0 ? t.slice(eq + 1) : argv[i + 1];
  const bad = v === undefined || (eq < 0 && v.startsWith("-")) || v.includes("\ufffd");
  if (bad || vals.has(k) || (v === "" && BAD_EMPTY.has(k))) deferNow(`flag ${k}`);
  vals.set(k, v);
  return eq >= 0 ? i : i + 1;
}

export function parseExhaustArgs(argv: readonly string[]): ExhaustArgs {
  const [vals, pos] = [new Map<string, string>(), [] as string[]];
  for (let i = 0; i < argv.length; i += 1) {
    const t = argv[i] ?? "";
    if (t.includes("\ufffd")) deferNow(`arg ${t}`);
    const next = parseFlag(argv, i, t, vals);
    if (next < 0) pos.push(t);
    else i = next;
  }
  const p = pos[0] ?? "";
  if (pos.length !== 2 || p === "" || p !== p.trim()) deferNow("exhaust args");
  return { p, m: pos[1] ?? "", vals };
}

export function assetsChangedAction(argv: readonly string[]): string {
  return `action: assets changed during write; rerun ${argv.map(shellQuote).join(" ")}`;
}
