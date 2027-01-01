import { trackingRef } from "../review/entry-e1.ts";
import type { Git } from "../review/refs.ts";
import { PyValueError } from "./forge/errors.ts";
import type { Target } from "./ports.ts";
import type { ReceiptRequest } from "./receipt-publication.ts";

/** `check_receipt_target`: before the writer locks the ref must be at `expected`, by default where it
 * is now; under them, file reads alone must find the same tip. A ref that is unreadable never passes. */
export function watchRef(
  git: Git,
  root: string,
  ref: string,
  expected?: string | null,
): ReceiptRequest["prepareTarget"] {
  const read = (): string | null | undefined => {
    try {
      return trackingRef(root, ref) ?? null;
    } catch {
      return undefined;
    }
  };
  const approved = expected === undefined ? read() : expected;
  const peels = (): boolean => {
    const out = git(["rev-parse", "--verify", "--quiet", "--end-of-options", ref + "^{commit}"]);
    return out.code === 0 && out.text.trim() === approved;
  };
  const check = (same: boolean) => {
    if (same) return true;
    throw new PyValueError(`${ref} changed before writing the landing receipt`);
  };
  return () => {
    const tip = read();
    check(tip !== undefined && (tip === approved || peels()));
    return () => check(read() === tip);
  };
}

/** The target the decision read; without a remote it has no ref, and nothing confirms it. */
export const watchTarget = (git: Git, root: string, t: Target): ReceiptRequest["prepareTarget"] =>
  watchRef(
    git,
    root,
    `refs/remotes/${t.remote}/${t.branch}`,
    t.remote === null ? "" : t.receiptLocalTip,
  );
