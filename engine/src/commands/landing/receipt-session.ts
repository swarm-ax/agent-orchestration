// A landing that writes a receipt decides again when the ledger it approved changed before the receipt
// was written. Both routes share this loop; `plan-session.ts` adds what a plan projects and holds.
import { Defer } from "../review/report-text.ts";
import { given, named, type LandArgs } from "./command.ts";
import { LANDING_RECHECK_ATTEMPTS, PyValueError, type FinishPorts } from "./forge/entry.ts";
import type { MergedResultCheck } from "./ports.ts";
import { publishReceipt, type ReceiptRequest } from "./receipt-publication.ts";

export { publishReceipt, type ReceiptRequest };
type Row = Record<string, unknown>;
type Append = (path: string, row: Row, keys: readonly string[]) => void;
type Publish = NonNullable<FinishPorts["publish"]>;
type Out = (line: string) => void;
export type ReceiptPorts = Pick<ReceiptRequest, "locks" | "realpath" | "current"> & {
  readonly stage: NonNullable<ReceiptRequest["output"]>["stage"];
  readonly deadline: () => number | undefined;
};
export type RefSession = Readonly<{
  watch: (prepareTarget: ReceiptRequest["prepareTarget"]) => void;
  /** Whether this decision replaces one that the ledger invalidated. It leaves the local files to the
   * effect check, as Python does. */
  repeated: () => boolean;
  append: (append: Append) => Append;
  check: (make: (out: Out) => MergedResultCheck, out: Out) => MergedResultCheck;
  publish: Publish;
  settle: (reset: () => void, decide: () => number) => number;
}>;

/** The approved ledger changed before its receipt, so the decision starts again. */
export class ReceiptChanged extends Defer {}

export function decideUntilPublished(
  decide: () => number,
  reset: () => void,
  failed: (error: unknown) => number,
): number {
  for (;;) {
    try {
      return decide();
    } catch (error) {
      if (!(error instanceof ReceiptChanged)) return failed(error);
      reset();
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
  let prepareTarget: ReceiptRequest["prepareTarget"] | undefined;
  // The merged-result checks that passed in this command, by input, with the lines each printed.
  const passed = new Map<string, readonly string[]>();
  return {
    watch(prepare) {
      prepareTarget = prepare;
    },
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
        if (before !== undefined) {
          before.forEach(out);
          return true;
        }
        const lines: string[] = [];
        const print = (line: string) => {
          lines.push(line);
          out(line);
        };
        const ok = make(print).run(input);
        if (ok) passed.set(key, lines);
        return ok;
      },
    }),
    // Other runs append unrelated rows all the time: one that lands between the preparation and the
    // locks repeats only the preparation. A relevant one is decided again once, and then holds.
    publish(target, bytes, validateEffect) {
      if (prepareTarget === undefined) throw new Defer("receipt target");
      const { stage, deadline, ...checks } = ports;
      const output = { target, bytes, stage };
      // `validateEffect` reads again all that Python does: the assets policy and the checkout.
      const inputs = () => undefined;
      const request = { ...checks, ledger, prepareTarget, inputs, validateEffect, output };
      for (let pass = 0; pass < LANDING_RECHECK_ATTEMPTS; pass++) {
        if (publishReceipt({ ...request, deadline: deadline() }) === "published") return;
        if (ports.current()) continue;
        if (!repeated) throw new ReceiptChanged("review ledger changed");
        break;
      }
      throw new PyValueError(
        "review ledger changed continuously during verification; rerun land-check",
      );
    },
    settle: (reset, decide) =>
      decideUntilPublished(
        decide,
        () => {
          repeated = true;
          reset();
        },
        (error) => {
          throw error;
        },
      ),
  };
}
