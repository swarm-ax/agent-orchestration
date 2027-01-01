// Both routes that write a receipt share this loop; `plan-session.ts` adds what a plan projects.
import { Defer } from "../review/report-text.ts";
import { given, named, type LandArgs } from "./command.ts";
import { LANDING_RECHECK_ATTEMPTS, PyValueError } from "./forge/entry.ts";
import type { MergedResultCheck } from "./ports.ts";
import { publishReceipt, type ReceiptRequest } from "./receipt-publication.ts";
import type { WatchedTarget } from "./receipt-target.ts";

export { publishReceipt, type ReceiptRequest };
type Row = Record<string, unknown>;
type Append = (path: string, row: Row, keys: readonly string[]) => void;
type Out = (line: string) => void;
export type ReceiptPorts = Pick<ReceiptRequest, "locks" | "realpath" | "current"> & {
  readonly stage: NonNullable<ReceiptRequest["output"]>["stage"];
  readonly deadline: () => number | undefined;
};
export type RefSession = Readonly<{
  watch: (target: WatchedTarget) => void;
  /** The target ref, once the effect check has passed: after that only its own check decides it. */
  moving: () => string | undefined;
  /** Whether this decision replaces an invalidated one. It leaves the files to the effect check. */
  repeated: () => boolean;
  append: (append: Append) => Append;
  check: (make: (out: Out) => MergedResultCheck, out: Out) => MergedResultCheck;
  publish: (target: string, bytes: string, validateEffect: () => void) => void;
  settle: (reset: () => void, decide: () => number) => number;
}>;

/** The approved ledger changed before its receipt, so the decision starts again. */
export class ReceiptChanged extends Defer {}

export function decideUntilPublished(
  decide: () => number,
  reset: () => void,
  failed?: (error: unknown) => number,
): number {
  for (;;) {
    try {
      return decide();
    } catch (error) {
      if (error instanceof ReceiptChanged) reset();
      else if (failed) return failed(error);
      else throw error;
    }
  }
}

/** The session of a receipt without a plan; `ledger` is its real path. */
export function refSession(
  a: LandArgs,
  ledger: string,
  ports: ReceiptPorts,
): RefSession | undefined {
  if (!given(a, "write_receipt") || named(a, "plan_ref")) return undefined;
  let [repeated, chain]: [boolean, string | undefined] = [false, undefined];
  let [target, moving]: [WatchedTarget | undefined, string | undefined] = [undefined, undefined];
  // The merged-result checks that passed, by input, with the lines each printed.
  const passed = new Map<string, readonly string[]>();
  return {
    watch: (next) => void ([target, moving] = [next, undefined]),
    moving: () => moving,
    repeated: () => repeated,
    append: (append) => (path, row, keys) => {
      const next = JSON.stringify(row);
      if (repeated && chain === next) return;
      append(path, row, keys);
      chain = next;
    },
    // A check that logs a row for this item would otherwise invalidate every repeated decision.
    check: (make, out) => ({
      run: (input) => {
        const { root, tip, head, command, env } = input;
        const key = JSON.stringify([root, tip, head, command, env]);
        const before = repeated ? passed.get(key) : undefined;
        if (before !== undefined) return (before.forEach(out), true);
        const lines: string[] = [];
        const print = (line: string) => (lines.push(line), out(line));
        const ok = make(print).run(input);
        if (ok) passed.set(key, lines);
        return ok;
      },
    }),
    // Other runs append unrelated rows all the time: one that lands between the preparation and the
    // locks repeats only the preparation. A relevant one is decided again once, and then holds.
    publish(path, bytes, validateEffect) {
      if (target === undefined) throw new Defer("receipt target");
      validateEffect();
      moving = target.ref;
      const { stage, deadline, ...checks } = ports;
      const output = { target: path, bytes, stage };
      // `validateEffect` reads again all that Python does: the assets policy and the checkout.
      const prepareTarget = target.prepare;
      const own = { ledger, prepareTarget, inputs: () => undefined, validateEffect, output };
      for (let pass = 0; pass < LANDING_RECHECK_ATTEMPTS; pass++) {
        if (publishReceipt({ ...checks, ...own, deadline: deadline() }) === "published") return;
        if (ports.current()) continue;
        if (!repeated) throw new ReceiptChanged("review ledger changed");
        break;
      }
      throw new PyValueError(
        "review ledger changed continuously during verification; rerun land-check",
      );
    },
    settle: (reset, decide) =>
      decideUntilPublished(decide, () => {
        repeated = true;
        reset();
      }),
  };
}
