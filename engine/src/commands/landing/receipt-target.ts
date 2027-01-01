import { trackingRef } from "../review/entry-e1.ts";
import type { Git } from "../review/refs.ts";
import { PyValueError } from "./forge/errors.ts";
import type { Target } from "./ports.ts";
import type { ReceiptRequest } from "./receipt-publication.ts";

/** `check_receipt_target` in two steps: before the writer locks the ref must be at `expected`, by
 * default where it is now; under them, file reads alone must find the same tip. Git is asked only to
 * peel a tip that differs. */
export function watchRef(
  git: Git,
  root: string,
  ref: string,
  expected: string | null = trackingRef(root, ref) ?? null,
): ReceiptRequest["prepareTarget"] {
  const check = (same: () => boolean) => {
    try {
      if (same()) return true;
    } catch {
      // A ref that cannot be read cannot confirm the decision.
    }
    throw new PyValueError(`${ref} changed before writing the landing receipt`);
  };
  return () => {
    let tip: string | undefined;
    check(() => {
      tip = trackingRef(root, ref);
      if ((tip ?? null) === expected) return true;
      const peel = ["rev-parse", "--verify", "--quiet", "--end-of-options", ref + "^{commit}"];
      const out = git(peel);
      return out.code === 0 && out.text.trim() === expected;
    });
    return () => check(() => trackingRef(root, ref) === tip);
  };
}

/** The target the decision read; a tip that was never read matches nothing. */
export const watchTarget = (git: Git, root: string, t: Target): ReceiptRequest["prepareTarget"] =>
  watchRef(git, root, `refs/remotes/${t.remote}/${t.branch}`, t.receiptLocalTip ?? "");
