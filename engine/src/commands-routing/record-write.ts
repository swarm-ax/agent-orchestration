import { realpathSync } from "node:fs";

import { AppendFailed } from "../commands/ledger/store.ts";
import { skillVersion } from "../commands/ops/usage-store.ts";
import type { ReadJournal } from "../commands/review/entry-e1.ts";
import type { Row } from "../commands/review/projection.ts";
import { reviewWriter } from "../commands/review/review-append.ts";
import { underReviewsLock } from "../commands/review/reviews-lock.ts";
import type { TailInvalidates } from "../commands/review/tail-guard.ts";
import { withGatesLock, type SelectHost } from "./plan-gate.ts";
import { conflictDefer, type RoutingEnv } from "./types.ts";

export type Target = {
  companion?: Row | undefined;
  ledger: string;
  gatesIndex?: string | undefined;
  assetsPath: string;
  assets: SelectHost["assets"];
  env: Readonly<Record<string, string | undefined>>;
  journal: ReadJournal;
  invalidates?: TailInvalidates;
  hooks?: RoutingEnv["selectHooks"];
  attempt?: number | undefined;
};

/** Acquires `.reviews.lock.sqlite` for a cap refusal when `--ref` and `--run-id` are set. */
export function verifyUnderReviewsLock(
  ledger: string,
  journal: ReadJournal,
  verify: boolean,
): void {
  const real = realpathSync.native(ledger);
  const changed = underReviewsLock(real, undefined, () =>
    !verify || journal.verify() ? undefined : "the host changed meanwhile",
  );
  if (changed !== undefined) conflictDefer(changed);
}
export function append(
  target: Target,
  row: Row,
  run: string | undefined,
): { ok: boolean; gateWarning: boolean } {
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
  // Acquire gates.json.lock.sqlite while holding .reviews.lock.sqlite, matching Python's lock order.
  const lockAndWrite = () => withGatesLock(target.gatesIndex, checkAndWrite);
  try {
    target.hooks?.beforeLock?.(target.attempt ?? 0);
    const done =
      run === undefined
        ? lockAndWrite()
        : underReviewsLock(realpathSync.native(ledger), undefined, () => {
            const start = target.hooks?.onLockMs === undefined ? 0 : globalThis.performance.now();
            try {
              return lockAndWrite();
            } finally {
              target.hooks?.onLockMs?.(globalThis.performance.now() - start);
            }
          });
    if (done.value !== undefined) conflictDefer(done.value);
    return { ok: true, gateWarning: done.gateWarning };
  } catch (error) {
    if (!(error instanceof AppendFailed)) throw error;
    return { ok: false, gateWarning: false };
  }
}
