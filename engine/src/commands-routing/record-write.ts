// The one row a recorded pick appends: a receipt under the reviews lock, its run ID read again
// inside it as `_append_ledger` deduplicates, or a floor row without the lock.
import { readFileSync, realpathSync } from "node:fs";

import { AppendFailed } from "../commands/ledger/store.ts";
import { skillVersion } from "../commands/ops/usage-store.ts";
import type { Row } from "../commands/review/projection.ts";
import { reviewWriter } from "../commands/review/review-append.ts";
import { underReviewsLock } from "../commands/review/reviews-lock.ts";
import { inputsOf, rowsSince, type Mark } from "./ledger-mark.ts";
import { overtaken } from "./record-state.ts";
import type { SelectHost } from "./select-host.ts";
import { deferNow } from "./types.ts";

export type Target = {
  ledger: string;
  assetsPath: string;
  assets: SelectHost["assets"];
  env: Readonly<Record<string, string | undefined>>;
  mark: Mark;
  /** `inputsOf` the checkouts, as the host read them. */
  roots: readonly string[];
  inputs: string;
  /** Python holds the lock for the whole call, so no gate appears there between check and row. */
  ungated: () => void;
};

/** Why not to append; returned, as the writer words anything its check throws as its own. */
function late({ ledger, mark }: Target, run: string): string | undefined {
  try {
    return overtaken(rowsSince(ledger, mark), run);
  } catch (error) {
    return error instanceof Error ? error.message : "the appended rows need Python";
  }
}

/** `false` when the append broke off after it began, which Python reports and does not retry. */
export function append(target: Target, row: Row, run: string | undefined): boolean {
  const { ledger, assetsPath, env } = target;
  const assets = { map: target.assets, text: readFileSync(assetsPath, "utf8") };
  const unchanged = (): void => {
    if (inputsOf(assetsPath, target.roots, env) !== target.inputs)
      deferNow("the host changed meanwhile");
  };
  const writer = reviewWriter(ledger, assets, { env, skillVersion: skillVersion() });
  writer.check();
  try {
    if (run === undefined) {
      unchanged();
      writer(row, () => undefined);
      return true;
    }
    const held = underReviewsLock(realpathSync.native(ledger), undefined, () => {
      target.ungated();
      unchanged();
      return writer(row, () => late(target, run));
    });
    if (held !== undefined) deferNow(held);
    return true;
  } catch (error) {
    if (!(error instanceof AppendFailed)) throw error;
    return false;
  }
}
