import { pythonRegex } from "../../parity/regex.ts";
import { deferNow, finish, handled } from "../shared/result.ts";

export function refuseExhaust(): never {
  return finish(
    handled(1, [
      "error: unsupported exhaust input",
      "action: correct the exhaust arguments or assets and rerun exhaust; nothing was recorded",
    ]),
  );
}

export type ExhaustArgs = { p: string; m: string; vals: Map<string, string> };

const VF = new Set(
  "--run-id --ledger --repo --assets --group --model --ref --now --catalog --schedule --coordination --complexity --risk --available --role --implementer --below-tier".split(
    " ",
  ),
);
const SWITCHES = new Set(["--self", "--ui", "--full"]);
const BAD_EMPTY = new Set(["--assets", "--ledger"]);
const NEGATIVE = pythonRegex(String.raw`^-(?:\d+(?:\.\d+)?|\.\d+)\Z`);
const HELP = pythonRegex(String.raw`^-h+\Z`);

function providerArg(pos: string[]): string {
  const p = pos[0] ?? "";
  if (pos.length !== 2) refuseExhaust();
  if (p === "" || p !== p.trim()) deferNow("exhaust args");
  return p;
}

function unknownFlag(t: string, k: string): void {
  if (!t.startsWith("-")) return;
  if (
    HELP.test(k) ||
    t === "--" ||
    t === "-" ||
    NEGATIVE.test(t) ||
    t.includes(" ") ||
    (k.startsWith("--") &&
      [...VF, ...SWITCHES, "--idempotency-key", "--help"].filter((flag) => flag.startsWith(k))
        .length === 1)
  )
    deferNow(`flag ${t}`);
  refuseExhaust();
}

function checkedValue(
  v: string | undefined,
  k: string,
  eq: number,
  vals: Map<string, string>,
): string {
  if (
    (v !== undefined && v.includes("\ufffd")) ||
    vals.has(k) ||
    (v === "" && ["--group", "--run-id", "--model"].includes(k))
  )
    deferNow(`flag ${k}`);
  if (
    eq < 0 &&
    v !== undefined &&
    (v === "-" || NEGATIVE.test(v) || (v.startsWith("-") && v.includes(" ")))
  )
    deferNow(`flag ${k}`);
  if (v === undefined || (eq < 0 && v.startsWith("-")) || (v === "" && BAD_EMPTY.has(k)))
    refuseExhaust();
  if (k === "--ref" && v.includes("://")) deferNow("--ref URL needs Python");
  return v;
}

export function parseExhaustArgs(argv: readonly string[]): ExhaustArgs {
  const [vals, pos] = [new Map<string, string>(), [] as string[]];
  for (let i = 0; i < argv.length; i++) {
    const t = argv[i] ?? "";
    if (t.includes("\ufffd")) deferNow(`arg ${t}`);
    const eq = t.indexOf("=");
    const k = eq >= 0 ? t.slice(0, eq) : t;
    if (eq < 0 && SWITCHES.has(k)) {
      vals.set(k, "true");
      continue;
    }
    if (!VF.has(k)) {
      unknownFlag(t, k);
      pos.push(t);
      continue;
    }
    const v = eq >= 0 ? t.slice(eq + 1) : argv[++i];
    const value = checkedValue(v, k, eq, vals);
    vals.set(k, value);
  }
  return { p: providerArg(pos), m: pos[1] ?? "", vals };
}
