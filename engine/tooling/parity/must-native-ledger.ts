import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import {
  differs,
  launch,
  seen,
  setUp,
  stageBinary,
  type Engine,
  type Wrap,
} from "./must-native-host.ts";

type Case = { ledger: string; args: string[]; want: string };
const ITEM = { repo: "orchard", role: "implementer", provider: "pool-a", effort: "high" };

/** The select and complete lines of one attempt. */
function attempt(
  n: number,
  model: string,
  times: string[],
  outcome: string,
  strata = "standard/low",
) {
  const [complexity, risk] = strata.split("/");
  const item = { ...ITEM, model, ref: `item-${n}`, run_id: `run-${n}`, complexity, risk };
  return [
    { event: "select", ts: times[0], ...item },
    { event: "complete", ts: times[1], ...item, outcome },
  ].map((row) => JSON.stringify(row));
}

function ledgerCases(): Case[] {
  // Keep the evidence age stable for both clocks and away from rounding boundaries.
  const now = Date.now();
  const ago = (hours: number): string => new Date(now - hours * 3_600_000).toISOString();
  const aged = Array.from({ length: 6 }, (_, i) =>
    attempt(i, "model-a", [ago(25), ago(24)], "failed"),
  );
  // Wall times of 7.5 s and 22.5 s, strata of unequal size and one failure make every figure a
  // fraction: the arithmetic a miscompiled sum turns into a wrong number.
  const at = (seconds: string): string[] => [
    "2026-12-01T10:00:00+00:00",
    `2026-12-01T10:00:${seconds}+00:00`,
  ];
  const [short, long] = [at("07.500000"), at("22.500000")];
  const decimal = [
    attempt(1, "model-b", short, "ok", "standard/high"),
    attempt(2, "model-a", long, "ok", "standard/high"),
    attempt(3, "model-a", short, "failed", "standard/high"),
    attempt(4, "model-b", long, "ok", "hard/medium"),
    attempt(5, "model-a", short, "ok", "hard/medium"),
    attempt(6, "model-b", short, "ok", "frontier/low"),
    attempt(7, "model-a", long, "ok", "frontier/low"),
  ];
  const text = (rows: string[][]): string => rows.flat().join("\n") + "\n";
  const pinned = ["--now", "2026-12-10T00:00:00+00:00"];
  const cases: Case[] = [];
  for (const clock of [[], ["--now", new Date(now).toISOString()]])
    for (const withCheck of [false, true])
      cases.push({
        ledger: text(aged),
        args: ["history", "--calibration", ...(withCheck ? ["--check"] : []), ...clock],
        want: withCheck ? "6 predictions" : "6 finished attempts",
      });
  const [calibration, compare] = [["--calibration"], ["--compare", "model-a,model-b"]];
  return [
    ...cases,
    { ledger: text(decimal), args: ["history", ...calibration, ...pinned], want: "7 finished" },
    { ledger: text(decimal), args: ["history", ...compare, ...pinned], want: "model-a" },
  ];
}

// The ordinary host may defer calibration and comparison to the Python cache before reaching the
// native formatter; each case runs without it, on the binary and on Node.
export function uncachedLedger(binary: string, node: Engine, wrap: Wrap): string[] {
  const { root, env } = setUp(wrap);
  try {
    const box = join(root, "box");
    const dir = join(box, "home/.config/agent-orchestration");
    const problems: string[] = [];
    const candidate = wrap(stageBinary(binary, root), root);
    for (const { ledger, args, want } of ledgerCases()) {
      const side = (engine: Engine) => {
        rmSync(box, { recursive: true, force: true });
        mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, "assets.yaml"), "version: 1\n");
        writeFileSync(join(dir, "ledger.jsonl"), ledger);
        const vars = { ...env, AO_LEDGER_CACHE: "0" };
        return seen(box, env.PATH, args, () => launch(engine, args, root, vars));
      };
      const native = side(candidate);
      const label = `AO_LEDGER_CACHE=0 ${args.join(" ")}`;
      if (native.done.status !== 0 || !native.run.outcome.stdout.includes(want)) {
        const why = native.done.signal ?? native.done.error?.message;
        problems.push(`${label}: ${why ?? "unexpected output or exit " + native.done.status}`);
        continue;
      }
      const found = differs(native.run, side(node).run);
      if (found !== undefined) problems.push(`${label}: differs from Node: ${found}`);
    }
    return problems;
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}
