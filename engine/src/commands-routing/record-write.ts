// The one row a recorded pick appends: a receipt under the reviews lock validated via
// `tail-guard.ts`, or a floor row without the reviews lock.
import { readFileSync } from "node:fs";

import { AppendFailed } from "../commands/ledger/store.ts";
import { skillVersion } from "../commands/ops/usage-store.ts";
import type { Row } from "../commands/review/projection.ts";
import { reviewWriter } from "../commands/review/review-append.ts";
import { underReviewsLock } from "../commands/review/reviews-lock.ts";
import type { TailInvalidates } from "../commands/review/tail-guard.ts";
import { activeLedgerPath, inputsOf, tailUnaffected, type Mark } from "./ledger-mark.ts";
import type { SelectHost } from "./select-host.ts";
import { conflictDefer, type RoutingEnv } from "./types.ts";

export type Target = {
  ledger: string;
  assetsPath: string;
  assets: SelectHost["assets"];
  env: Readonly<Record<string, string | undefined>>;
  mark: Mark;
  /** `inputsOf` the checkouts, as the host read them. */
  roots: readonly string[];
  inputs: string;
  inputsUnchanged?: () => boolean;
  /** Python holds the lock for the whole call, so no gate appears there between check and row. */
  ungated: () => void;
  invalidates?: TailInvalidates;
  hooks?: RoutingEnv["selectHooks"];
  attempt?: number | undefined;
};

/** Why not to append; returned, as the writer words anything its check throws as its own. */
function late({ ledger, mark, invalidates }: Target): string | undefined {
  return tailUnaffected(ledger, mark, invalidates) ? undefined : "the ledger changed meanwhile";
}

/** `false` when the append broke off after it began, which Python reports and does not retry. */
export function append(target: Target, row: Row, run: string | undefined): boolean {
  const { ledger, assetsPath, env } = target;
  const assets = { map: target.assets, text: readFileSync(assetsPath, "utf8") };
  const unchanged = (): void => {
    const ok =
      target.inputsUnchanged !== undefined
        ? target.inputsUnchanged()
        : inputsOf(assetsPath, target.roots, env) === target.inputs;
    if (!ok) conflictDefer("the host changed meanwhile");
  };
  const writer = reviewWriter(ledger, assets, { env, skillVersion: skillVersion() });
  writer.check();
  const checkAndWrite = () => {
    unchanged();
    return writer(row, () => late(target));
  };
  try {
    target.hooks?.beforeLock?.(target.attempt ?? 0);
    const held =
      run === undefined
        ? checkAndWrite()
        : underReviewsLock(activeLedgerPath(ledger), undefined, () => {
            const start = target.hooks?.onLockMs === undefined ? 0 : globalThis.performance.now();
            try {
              target.ungated();
              return checkAndWrite();
            } finally {
              target.hooks?.onLockMs?.(globalThis.performance.now() - start);
            }
          });
    if (held !== undefined) conflictDefer(held);
    return true;
  } catch (error) {
    if (!(error instanceof AppendFailed)) throw error;
    return false;
  }
}
