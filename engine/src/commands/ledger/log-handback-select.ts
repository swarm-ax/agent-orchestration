// Read-only receipt selection and append deduplication across numbered ledger segments.
import { createHash } from "node:crypto";
import { realpathSync, statSync } from "node:fs";
import { dirname, relative } from "node:path";

import type { PyObject } from "../landing/forge/py-json.ts";
import { deferNow } from "../shared/result.ts";
import type { Target } from "./common.ts";
import {
  collectReceipt,
  decodeReceipt,
  matchingOutcome,
  type Receipt,
  type Scope,
  type Seen,
} from "./log-handback-receipt.ts";
import { toplevel, type LogCheckout } from "./log-repo.ts";
import { ledgerLines, suffixesOf } from "./reader.ts";
import { appendPreflight } from "./store.ts";

function safeAttemptPath(target: Target, checked: LogCheckout): void {
  try {
    if (!statSync(dirname(target.real)).isDirectory())
      deferNow("handback ledger folder needs Python");
  } catch {
    deferNow("handback ledger folder needs Python");
  }
  let checkout: string;
  try {
    checkout = realpathSync(toplevel(checked.root) ?? checked.root.cwd);
  } catch {
    return deferNow("checkout path needs Python");
  }
  const fromCheckout = relative(checkout, target.real);
  if (fromCheckout === "" || (!fromCheckout.startsWith("../") && fromCheckout !== ".."))
    deferNow("handback ledger inside checkout");
}

export function safeAttemptTarget(target: Target, checked: LogCheckout): void {
  safeAttemptPath(target, checked);
  appendPreflight(target.real);
  if (suffixesOf(target.real).some((name) => name.startsWith(".archive-")))
    deferNow("handback archives need Python");
}

/** Compare the ordered logical stream, so moving the active file to an archive is harmless. */
function snapshot(
  real: string,
  read: (line: string, inPrefix: boolean) => void,
  prefix = Infinity,
): { digest: string; size: number } {
  const hash = createHash("sha256");
  let size = 0;
  for (const { text } of ledgerLines(real, { stable: true })) {
    const inPrefix = size++ < prefix;
    if (inPrefix) hash.update(text).update("\n");
    read(text, inPrefix);
  }
  return { digest: hash.digest("hex"), size };
}

export function handbackSelection(
  target: Target,
  checked: LogCheckout,
  scope: Scope,
): {
  select: Seen;
  complete: Seen | undefined;
  merged: PyObject;
  overrides: ReadonlyMap<string, unknown>;
  sources: ReadonlyMap<string, string>;
  check: () => boolean;
} {
  safeAttemptPath(target, checked);
  appendPreflight(target.real, target.rotateAt);
  const receipt: Receipt = { overrides: new Map(), sources: new Map() };
  const fingerprint = snapshot(target.real, (line) => collectReceipt(receipt, line, scope));
  const { select, complete, merged, overrides, sources } = receipt;
  if (select === undefined || merged === undefined) deferNow("handback receipts need Python");
  const check = (): boolean => {
    appendPreflight(target.real, target.rotateAt);
    let latest = complete?.row.get("outcome");
    const current = snapshot(
      target.real,
      (line, inPrefix) => {
        if (inPrefix) return;
        const outcome = matchingOutcome(decodeReceipt(line), scope);
        if (outcome === undefined) deferNow("handback ledger changed");
        latest = outcome;
      },
      fingerprint.size,
    );
    if (current.size < fingerprint.size || current.digest !== fingerprint.digest)
      deferNow("handback ledger changed");
    return latest === scope.outcome;
  };
  return { select, complete, merged, overrides, sources, check };
}
