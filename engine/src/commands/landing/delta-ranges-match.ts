// What two reviewed ranges have in common, read without a replay before the lock.
import type * as rev from "../review/entry.ts";
import type { RC } from "./node-review-context.ts";
import { mergeUpdate, preserves } from "./replay-probe.ts";

type Git = rev.Git;
/** What a walk reads. A class whose constructor takes an RC does not compile natively. */
export type Source = Pick<RC, "o" | "pre" | "pol" | "git"> & {
  entries: RC["entries"] | undefined;
  ledgerChanged: (() => boolean) | undefined;
};
export type Range = { readonly base: string; readonly head: string };
export const keyOf = (r: Range): string => r.base + ".." + r.head;
export const within = (inner: ReadonlySet<string>, outer: ReadonlySet<string>): boolean =>
  Array.from(inner).every((sha) => outer.has(sha));
export const ancestor = (git: Git, a: string, b: string): boolean =>
  git(["merge-base", "--is-ancestor", a, b]).code === 0;

/** `git` without its replays, and whether one was asked for: only that replay could decide. */
export function readOnly(git: Git): { git: Git; asked: () => boolean } {
  let asked = false;
  const read: Git = (args, input) => {
    if (args[0] !== "merge-tree") return git(args, input);
    asked = true;
    return { code: 1, stdoutBytes: new Uint8Array(), stdout: "", stderr: "", text: "" };
  };
  return { git: read, asked: () => asked };
}
/** Whether one range may carry the other's review, as far as a probe can tell. */
export function mayMatch(git: Git, a: Range, b: Range): boolean {
  const may = (x: Range, y: Range) => preserves(git, x, y, true, true) || mergeUpdate(git, x, y);
  return may(a, b) || may(b, a);
}
/** Whether only files that a text-only allowance names separate two commits. */
export function mayText(git: Git, paths: readonly string[], from: string, to: string): boolean {
  if (paths.length === 0 || !ancestor(git, from, to)) return false;
  const files = git(["diff", "--name-only", "--no-renames", "-z", from, to, "--"]).stdout;
  const allowed = (file: string) =>
    paths.some((path) => (path.endsWith("/") ? file.startsWith(path) : file === path));
  return files.split("\0").filter(Boolean).every(allowed);
}
