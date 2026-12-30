import { dirname, join } from "node:path";

import type { PyJson } from "../landing/forge/py-json.ts";
import { prepareCommandGate } from "../ledger/command-gate.ts";
import { gateDigest, gateLabel } from "../ledger/gate-rows.ts";
import { GATE_RECORD_WARNING } from "../ledger/gate-state.ts";
import { Deferral, handled } from "../shared/result.ts";
import { save } from "./completion-receipts.ts";
import type { Target, Edit } from "./dispatch-context.ts";
import { planRepo } from "./plan-fields.ts";
import { threadsOf } from "./records.ts";

function gate(t: Target, reason?: string, manual?: string) {
  const { env, plan, item, step, now, row, layout, book, host } = t;
  const repo = planRepo(plan, host.defaultRepo);
  const entries = Object.values(book)
    .filter((r) => r.item === item)
    .map(
      (r): PyJson =>
        new Map<string, PyJson>(
          Object.entries(r).flatMap(([key, value]): [string, PyJson][] =>
            value === undefined
              ? []
              : [
                  [
                    key,
                    typeof value === "object"
                      ? new Map<string, PyJson>(Object.entries(value))
                      : value,
                  ],
                ],
          ),
        ),
    );
  const ledger = join(dirname(env.assetsPath), "ledger.jsonl");
  return prepareCommandGate(env, ledger, {
    gate: "item-dispatch",
    label: gateDigest([plan.path, null]).slice(0, 12) + ":" + gateLabel(item),
    root: env.cwd,
    now: "",
    preciseNow: now,
    ...(repo === undefined ? {} : { repo }),
    ...(reason === undefined ? {} : { hold: { reason } }),
    ...(manual === undefined ? {} : { manual }),
    inputs: new Map<string, PyJson>([
      ["step", step],
      ["worker", t.worker !== undefined ? [t.worker] : null],
      ["run", t.run ?? null],
      ["harness", t.harness ?? null],
      ["state", row.state],
      ["owners", threadsOf(layout)(row).map((id): PyJson => id)],
      ["receipts", entries],
    ]),
  });
}

export { GATE_RECORD_WARNING };

export function preparePassGate(t: Target): (() => string[]) | undefined {
  return t.host.gateLedger === undefined ? undefined : gate(t);
}

export function outcome(
  t: Target,
  lines: string[],
  action: string,
  reason?: string,
  data?: string,
  manual?: string,
): Edit {
  const code = reason === "dispatch-guard" ? 1 : 0;
  const result = (notes: string[]) => handled(code, [...notes, ...lines, "action: " + action]);
  const record =
    reason === undefined && manual === undefined && t.host.gateLedger === undefined
      ? undefined
      : gate(t, reason, manual);
  return {
    result: result([]),
    commit: (write) => {
      const done =
        data === undefined ? write() : save(t.plan.path + ".dispatch.json", data, [], write);
      if (done.status !== "handled" || done.exitCode !== code || !record) return done;
      try {
        return result(record());
      } catch (error) {
        if (data === undefined && error instanceof Deferral) throw error;
        return result([GATE_RECORD_WARNING]);
      }
    },
  };
}
