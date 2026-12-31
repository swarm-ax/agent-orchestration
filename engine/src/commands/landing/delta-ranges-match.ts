// What two reviewed ranges have in common.
import { pythonRegex } from "../../parity/regex.ts";
import * as rev from "../review/entry.ts";
import { emptyDelta } from "./delta-ranges-evidence.ts";
import { PyValueError } from "./forge/errors.ts";
import type { RC } from "./node-review-context.ts";
import { automatic, mergeUpdate, preserves } from "./replay-probe.ts";

type Git = rev.Git;
/** What a walk reads. A class whose constructor takes an RC does not compile natively. */
export type Source = Pick<RC, "o" | "pre" | "pol" | "git"> & { entries: RC["entries"] | undefined };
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
const FRONT_END = pythonRegex(String.raw`[\n\v\f\x1c-\x1e\x85\u2028\u2029]---(?:\n|\Z)`);

function frontMatter(git: Git, oid: string): string | undefined {
  const out = git(["cat-file", "blob", oid]);
  if (out.code !== 0) return undefined;
  const text = out.text.startsWith("\uFEFF") ? out.text.slice(1) : out.text;
  if (text !== "---" && !text.startsWith("---\n")) return "";
  const end = FRONT_END.exec(text);
  return end === null ? text : text.slice(0, end.index + end[0].length);
}
/** `_text_only_delta`: the delta changes only text files below `paths` and no front matter. */
function textOnly(git: Git, paths: readonly string[], old: Range, next: Range): boolean {
  if (paths.length === 0 || old.base !== next.base || old.head === next.head) return false;
  if (!ancestor(git, old.head, next.head)) return false;
  const tail = ["-z", "--no-renames", "--no-ext-diff", old.head, next.head, "--"];
  const raw = git(["diff", "--raw", "--no-abbrev", "--ignore-submodules=none", ...tail]);
  const stats = git(["diff", "--numstat", "--no-textconv", ...tail]);
  if (raw.code !== 0 || stats.code !== 0) return false;
  if (stats.stdout.split("\0").some((entry) => entry.startsWith("-\t-\t"))) return false;
  const parts = raw.stdout.split("\0");
  for (let i = 0; i + 1 < parts.length; i += 2) {
    const [before, after, from = "", to = ""] = (parts[i] ?? "").slice(1).split(" ");
    const path = parts[i + 1] ?? "";
    const allowed = paths.some((x) => (x.endsWith("/") ? path.startsWith(x) : path === x));
    if (!allowed || after !== "100644") return false;
    if (before === "000000") continue;
    const front = frontMatter(git, from);
    if (before !== "100644" || front === undefined || front !== frontMatter(git, to)) return false;
  }
  return true;
}
/** The replay answers that one probed decision assumes. `next` moves to an untried combination. */
class Guesses {
  private readonly trail: { key: string; answer: boolean }[] = [];
  ask(key: string): boolean {
    const known = this.trail.find((guess) => guess.key === key);
    if (!known) this.trail.push({ key, answer: false });
    return known?.answer === true;
  }
  next(): boolean {
    while (this.trail.at(-1)?.answer === true) this.trail.pop();
    const last = this.trail.at(-1);
    if (last) last.answer = true;
    return last !== undefined;
  }
}
/** Range facts that may need a replay. With `guesses`, those that do ask it instead of Git. */
export class RangeFacts {
  guesses: Guesses | undefined;
  private readonly known = new Map<string, boolean>();
  private readonly probed = new Map<string, "yes" | "no" | "replay">();
  private readonly from: Source;
  private readonly paths: readonly string[];
  constructor(from: Source, paths: readonly string[]) {
    this.from = from;
    this.paths = paths;
  }
  /** Answer replays with guesses until `guesses` is unset. */
  guess(): Guesses {
    this.guesses = new Guesses();
    return this.guesses;
  }
  private once(key: string, work: () => boolean): boolean {
    const known = this.known.get(key) ?? work();
    this.known.set(key, known);
    return known;
  }
  /** What a match is without a replay. */
  private probe(old: Range, next: Range): "yes" | "no" | "replay" {
    const { git } = this.from;
    if (textOnly(git, this.paths, old, next)) return "yes";
    // Replaying a range onto its own head changes nothing.
    if (next.base === old.head) return emptyDelta(git, next.base, next.head) ? "yes" : "no";
    const read = readOnly(git);
    if (preserves(read.git, old, next, true, false)) return "yes";
    const may = read.asked() || preserves(read.git, old, next, true, true);
    return may || mergeUpdate(git, old, next) ? "replay" : "no";
  }
  /** `matches_range`. */
  matches(old: Range, next: Range): boolean {
    const [from, to] = [keyOf(old), keyOf(next)];
    if (from === to) return true;
    const key = from + " " + to;
    if (!this.guesses)
      return this.once(key, () => {
        const { git } = this.from;
        if (textOnly(git, this.paths, old, next)) return true;
        return preserves(git, old, next, false) || automatic(git, old, next, false);
      });
    const probed = this.probed.get(key) ?? this.probe(old, next);
    this.probed.set(key, probed);
    return probed === "replay" ? this.guesses.ask(key) : probed === "yes";
  }
  /** `_is_automatic_merge`. A replay's store would hide the checkout's objects from `rev-parse`. */
  automatic(sha: string): boolean {
    if (this.guesses) return this.guesses.ask(sha);
    const { git, pre, o } = this.from;
    const real: Git = (args, input) => {
      if (args.at(-2) !== "--git-path") return git(args, input);
      const { code, stdoutBytes, stdout, stderr, text } = git([
        ...args.slice(0, -2),
        "--git-common-dir",
      ]);
      return { code, stdoutBytes, stdout, stderr, text: text.trimEnd() + "/objects\n" };
    };
    try {
      return this.once(sha, () => rev.remergeEmpty(real, pre.repoDir, sha, o.env));
    } catch (err) {
      if (err instanceof PyValueError) return false;
      throw err;
    }
  }
}
