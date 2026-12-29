import type { Accepted } from "../../commands-dispatch/receipt-lookup.ts";
import type { DispatchEnv } from "../../commands-dispatch/result.ts";
import { commitDispatchGate } from "../../commands-dispatch/verdict-gate.ts";
import {
  boundRow,
  checkRow,
  type Plan as VerdictPlan,
} from "../../commands-dispatch/verdict-rows.ts";
import { readRegularFile } from "../../regular-file.ts";
import { skillVersion } from "../ops/usage-store.ts";
import { reviewWriter } from "../review/review-append.ts";
import { reviewsLockBudget } from "../review/reviews-lock.ts";
import { Deferral, handled, type CommandResult } from "../shared/result.ts";
import {
  underWriteLock,
  withDispatchLocks,
  type TailInvalidates,
} from "./dispatch-selection-deps.ts";

export type BindInput = {
  accepted: Accepted;
  plan: VerdictPlan;
  invalidates: TailInvalidates;
  env: DispatchEnv & { env: Readonly<Record<string, string | undefined>> };
};

const LEDGER_WRITE_ERROR =
  "action: restore ledger write access and rerun the same item --dispatch command with the same observation";

function sameCheckRow(
  a: Readonly<Record<string, unknown>>,
  b: Readonly<Record<string, unknown>>,
): boolean {
  const keys = Object.keys(b).filter((k) => k !== "ts");
  for (const key of keys) {
    if (JSON.stringify(a[key]) !== JSON.stringify(b[key])) return false;
  }
  return true;
}

export function bindSelection(
  sel: BindInput,
  request: string,
): { ok: true; notes: string[]; writeCheck: () => boolean } | { ok: false; error: CommandResult } {
  const { accepted, plan, invalidates, env } = sel;
  const real = accepted.view.real;
  const assetsText = readRegularFile(accepted.assetsPath, "utf8");
  const writer = reviewWriter(
    real,
    { map: accepted.assets, text: assetsText },
    { env: env.env, skillVersion: skillVersion() },
  );
  writer.check();
  const verify = () => accepted.journal.verify({ invalidates });
  const state: { notes: string[] | undefined; wrote: boolean } = {
    notes: undefined,
    wrote: false,
  };
  const budget = env.lockBudget ?? reviewsLockBudget(env.env);
  try {
    withDispatchLocks(real, plan.role === "implementer", budget, () => {
      if (!verify()) throw new Deferral("selection tail changed");
      const bound = commitDispatchGate(
        { accepted, plan, invalidates },
        { ...env, lockBudget: budget },
        () => {
          if (!verify()) return false;
          if (plan.bound !== undefined) return underWriteLock(real, () => true);
          const held = writer(boundRow(plan), () => (verify() ? undefined : "__tail_changed__"));
          if (held !== undefined) return false;
          state.wrote = true;
          return true;
        },
      );
      if (bound === undefined) throw new Deferral("selection tail changed");
      state.notes = bound;
    });
  } catch (error) {
    if (error instanceof Deferral && !state.wrote) throw error;
    return { ok: false, error: handled(1, [LEDGER_WRITE_ERROR]) };
  }
  const writeCheck = (): boolean => {
    const row = { ...checkRow(plan), request };
    if (accepted.view.entries.some((e) => sameCheckRow(e.row, row))) return true;
    try {
      writer(row, () => undefined);
      return true;
    } catch {
      return false;
    }
  };
  return { ok: true, notes: state.notes ?? [], writeCheck };
}
