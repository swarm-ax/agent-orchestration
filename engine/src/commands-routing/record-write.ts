import { realpathSync } from "node:fs";

import { AppendFailed } from "../commands/ledger/store.ts";
import { skillVersion } from "../commands/ops/usage-store.ts";
import type { ReadJournal } from "../commands/review/entry-e1.ts";
import type { Row } from "../commands/review/projection.ts";
import { reviewWriter } from "../commands/review/review-append.ts";
import { underReviewsLock } from "../commands/review/reviews-lock.ts";
import type { TailInvalidates } from "../commands/review/tail-guard.ts";
import type { SelectHost } from "./select-host.ts";
import { conflictDefer, type RoutingEnv } from "./types.ts";

export type Target = {
  companion?: Row | undefined;
  ledger: string;
  assetsPath: string;
  assets: SelectHost["assets"];
  env: Readonly<Record<string, string | undefined>>;
  journal: ReadJournal;
  invalidates?: TailInvalidates;
  hooks?: RoutingEnv["selectHooks"];
  attempt?: number | undefined;
};

/** `false` when the append broke off after it began, which Python reports and does not retry. */
export function append(target: Target, row: Row, run: string | undefined): boolean {
  const { ledger, assetsPath, env, journal, invalidates } = target;
  const file = journal.readFile(assetsPath);
  if (file.kind !== "file") return conflictDefer("the host changed meanwhile");
  const assets = { map: target.assets, text: file.bytes.toString("utf8") };
  let hostVerified = false;
  journal.addCheck(() => {
    hostVerified = true;
    return true;
  });
  const writer = reviewWriter(ledger, assets, { env, skillVersion: skillVersion() });
  writer.check();
  const checkAndWrite = () =>
    writer(
      row,
      () => {
        if (journal.verify(target.companion || invalidates === undefined ? {} : { invalidates }))
          return undefined;
        return hostVerified ? "the ledger changed meanwhile" : "the host changed meanwhile";
      },
      undefined,
      target.companion,
    );
  try {
    target.hooks?.beforeLock?.(target.attempt ?? 0);
    const held =
      run === undefined
        ? checkAndWrite()
        : underReviewsLock(realpathSync.native(ledger), undefined, () => {
            const start = target.hooks?.onLockMs === undefined ? 0 : globalThis.performance.now();
            try {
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
