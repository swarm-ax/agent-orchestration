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
const BAD_EMPTY = new Set(["--group", "--run-id", "--model", "--assets", "--ledger"]);

function providerArg(pos: string[]): string {
  const p = pos[0] ?? "";
  if (pos.length !== 2 || p === "" || p !== p.trim()) refuseExhaust();
  return p;
}

function setSwitch(vals: Map<string, string>, key: string): void {
  if (vals.has(key)) refuseExhaust();
  vals.set(key, "true");
}

export function parseExhaustArgs(argv: readonly string[]): ExhaustArgs {
  const [vals, pos] = [new Map<string, string>(), [] as string[]];
  for (let i = 0; i < argv.length; i++) {
    const t = argv[i] ?? "";
    if (t.includes("\ufffd")) refuseExhaust();
    const eq = t.indexOf("=");
    const k = eq >= 0 ? t.slice(0, eq) : t;
    if (eq < 0 && SWITCHES.has(k)) {
      setSwitch(vals, k);
      continue;
    }
    if (!VF.has(k)) {
      if (t.startsWith("-")) refuseExhaust();
      pos.push(t);
      continue;
    }
    const v = eq >= 0 ? t.slice(eq + 1) : argv[++i];
    const bad = v === undefined || (eq < 0 && v.startsWith("-")) || v.includes("\ufffd");
    if (bad || vals.has(k) || (v === "" && BAD_EMPTY.has(k))) refuseExhaust();
    if (k === "--ref" && v.includes("://")) deferNow("--ref URL needs Python");
    vals.set(k, v);
  }
  return { p: providerArg(pos), m: pos[1] ?? "", vals };
}
