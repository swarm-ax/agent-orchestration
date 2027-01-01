import { trackingRef } from "../review/entry-e1.ts";
import type { Git } from "../review/refs.ts";
import { Defer } from "../review/report-text.ts";
import { PyValueError } from "./forge/errors.ts";
import type { Target } from "./ports.ts";
import type { ReceiptRequest } from "./receipt-publication.ts";

export type WatchedTarget = Readonly<{ ref: string; prepare: ReceiptRequest["prepareTarget"] }>;

/** `check_receipt_target`: before the writer locks the ref must be at the commit of `expected`, by
 * default where it is now; under them, file reads alone must find the same tip. An unreadable ref
 * never passes. With `expected`, a tip that moved is prepared again, outside the locks.
 * `live` is the commit of the ref that the decision approved. */
export function watchRef(
  git: Git,
  root: string,
  ref: string,
  expected?: string | null,
  live: string | null | undefined = expected,
): ReceiptRequest["prepareTarget"] {
  const read = (): string | null | undefined => {
    try {
      return trackingRef(root, ref) ?? null;
    } catch {
      return undefined;
    }
  };
  const approved = expected === undefined ? read() : expected;
  // By its id: the ref itself can move and come back while Git reads it.
  const commit = (id: string): string => {
    const out = git(["rev-parse", "--verify", "--quiet", "--end-of-options", id + "^{commit}"]);
    return out.code === 0 ? out.text.trim() : "";
  };
  // An approved ref that only Git can read leaves the whole command to Python from the start.
  if (live !== "" && read() === undefined && commit(ref) === live)
    throw new Defer("receipt target");
  const same = (tip: string | null | undefined): boolean => {
    if (tip === undefined || tip === approved) return tip !== undefined;
    const id = commit(tip ?? "");
    return id !== "" && (id === approved || id === commit(approved ?? ""));
  };
  const check = (passed: boolean) => {
    if (passed) return true;
    throw new PyValueError(`${ref} changed before writing the landing receipt`);
  };
  return () => {
    const tip = read();
    check(same(tip));
    return () => read() === tip || (expected === undefined && check(false));
  };
}

/** The target the decision read; without a remote it has no ref, and nothing confirms it. */
export function watchTarget(git: Git, root: string, t: Target): WatchedTarget {
  const ref = `refs/remotes/${t.remote}/${t.branch}`;
  const expected = t.remote === null ? "" : t.receiptLocalTip;
  return { ref, prepare: watchRef(git, root, ref, expected) };
}
