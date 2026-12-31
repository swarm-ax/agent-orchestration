// Replay the ledger's reservations before using a verdict (orch_review_correction.replay_cycle).
import { createHash } from "node:crypto";

import { pythonRegex } from "../../parity/regex.ts";
import * as rev from "../review/entry.ts";
import { gitBytes, hashGitBlobs, parseRawDiff } from "../review/manifest-git.ts";
import { Defer, PyValueError } from "../review/node-round-adapters.ts";
import { pending, validate } from "./cap-eligibility.ts";
import {
  same,
  invalid,
  checked,
  reserve,
  replayReservations,
  type PatchChanged,
} from "./cap-reservations.ts";
import { updateRange, verbatimPatchId } from "./cap-update.ts";
import * as c from "./entry-l4b.ts";
import { surrogateEscapeDecode } from "./remote-name.ts";

type RC = Parameters<typeof updateRange>[0];
type Row = rev.Row;
type Range = c.CapRange;
type Input = { rc: RC; seen: rev.CapHistory; ref: string; command: (...extra: string[]) => string };

// Read the commit itself: rev-list can hide a parent at a shallow boundary.
export function committedCandidate(
  rc: RC,
  base: string,
  head: string,
): { tree: string; parent: string; digest: string } | null {
  const { repoDir: root } = rc.pre;
  const { env } = rc.o;
  const header =
    gitBytes(root, ["cat-file", "commit", head], env).toString("latin1").split("\n\n")[0] ?? "";
  const lines = header.split("\n");
  const tree = lines[0]?.slice(5) ?? "";
  const parents = lines.filter((line) => line.startsWith("parent "));
  if (parents.length !== 1) return null;
  const parent = parents[0]?.slice(7) ?? "";
  if (!rev.isCommitSha(tree) || !rev.isCommitSha(parent)) throw new Defer("cap commit header");
  const flags = ["--raw", "-r", "-z", "--no-abbrev", "--no-renames", "--ignore-submodules=none"];
  const entries = parseRawDiff(gitBytes(root, ["diff-tree", ...flags, base, head, "--"], env));
  const blob = (mode: string) => mode !== "000000" && mode !== "160000";
  const ids = entries.filter((e) => blob(e.newMode)).map((e) => e.newOid);
  const hashes = hashGitBlobs(root, ids, env);
  const digest = createHash("sha256").update(base + "\0" + tree + "\0");
  for (const { path, newMode, newOid } of entries) {
    const content = blob(newMode)
      ? hashes.get(newOid)
      : createHash("sha256").update(newOid).digest();
    if (!content) throw new Defer("cap candidate blob");
    digest
      .update(path)
      .update("\0" + newMode)
      .update(content);
  }
  return { tree, parent, digest: digest.digest("hex") };
}

function nonblocking(row: Row, options: Row) {
  if (rev.truthy(row.unexecuted) || !["clean", "findings"].includes(String(row.result)))
    return false;
  const kinds = Object.keys(rev.projectedCounts(row, options) ?? {});
  const allowed = options.after_cap_nonblocking;
  return kinds.length
    ? Array.isArray(allowed) && kinds.every((k) => allowed.includes(k))
    : row.result === "clean";
}

function cycleOf({ rc, seen, ref }: Input, spend: Row) {
  const env = rc.o.env;
  const git = rev.reviewGit(rc.exec, { cwd: rc.pre.repoDir, env, keepEnv: Object.keys(env) });
  const observation = new c.VersionObservation(git, rc.pre.repoDir, ref, { ...rc.pre.li.target });
  const patchChanged: PatchChanged = (prior, base, head) => {
    const { kind, error } = observation.transition(prior, base, head, { allowUnionConflict: true });
    if (error)
      return invalid(
        `missing ${error.missing} for ${error.endpoints.join(" ")}; ${error.recovery} and retry`,
      );
    return kind === "patch-changed";
  };
  return { patchChanged, ...replayReservations(seen.snapshots, spend, patchChanged) };
}

/** The final round of the active slot. An inconsistent record raises Python's `ValueError`.
 * @public Its replay cases import it. */
export function recordedVerdict(
  rounds: readonly Row[],
  { facts, slot }: Pick<ReturnType<typeof replayReservations>, "facts" | "slot">,
  options: Row,
  close: string,
): Row | undefined {
  const cycle = facts.active?.cycle;
  const matches = (r: Row) => rev.sameRun(r.run_id, slot.worker_run);
  if (rounds.some((r) => rev.truthy(r.cap_cycle) && (r.cap_cycle !== cycle || !matches(r))))
    return invalid(
      "restore the bound final verdict and its original reservation, then rerun land-check",
    );
  const final = rounds.find(
    (r) => rev.truthy(r.cap_decision) && !rev.capRebaseReceipt(r) && matches(r),
  );
  if (final) {
    const clean = final.cap_decision === "land";
    if (facts.fixOrigin && clean && !nonblocking(final, options))
      invalid("corrected review has findings; " + close);
    if (
      !same(final, slot) ||
      rev.truthy(final.unexecuted) ||
      (slot.cap_v1 === 1 &&
        (final.cap_cycle !== cycle || (final.cap_selection ?? null) !== (slot.selection ?? null)))
    )
      invalid("restore the verdict for the exact bound review and rerun land-check");
    const binding = c.activeCapBinding(facts);
    if (!binding) throw new Defer("missing cap binding");
    const evidence = { tag: "verdict" as const, binding, receipt: String(final.run_id), clean };
    checked(c.transitionCap(facts, { tag: "intent", event: "RECORD", evidence }));
  }
  return final;
}

function correction(input: Input, spend: Row, current: Range) {
  const { rc, seen, ref, command } = input;
  const replayed = cycleOf(input, spend);
  const { patchChanged, facts, slots, slot } = replayed;
  const cycle = facts.active?.cycle;
  const close = command("--close-and-redesign");
  const final = recordedVerdict(seen.rounds, replayed, rc.pol.lp.options, close);
  if (final) {
    if (final.cap_decision === "land" && slot.cap_v1 === 1)
      validate(rc, spend, slot, final, !!facts.fixOrigin);
    return final;
  }
  if (cycle === undefined) return {};
  const propose = () => {
    if (same(slot, current)) return pending(rc, ref, spend, slot);
    const next = reserve(patchChanged, spend, facts.fixOrigin, current, cycle, close);
    const proposed = checked(
      c.transitionCap(facts, { tag: "intent", event: "RESERVE_NEW", evidence: next }),
    );
    const stored = c.activeCapBinding(proposed);
    if (stored)
      checked(c.transitionCap(proposed, { tag: "intent", event: "BIND", evidence: stored }));
    const prior = slots.get(JSON.stringify([current.base, current.head]));
    if (rev.truthy(prior?.worker_run))
      return command("--base", current.base, "--head", current.head);
    return pending(rc, ref, spend, prior ?? current);
  };
  return propose();
}

type Recovery = { reason: null; final: Row } | { reason: string; action: string };
export function recoverCycle(input: Input, spend: Row, current: Range): Recovery {
  try {
    const result = correction(input, spend, current);
    return typeof result === "string"
      ? { reason: "post-cap-correction-pending", action: result }
      : { reason: null, final: result };
  } catch (error) {
    if (!(error instanceof PyValueError)) throw error;
    return { reason: "post-cap-correction-invalid", action: error.message };
  }
}

// Python compares both the verbatim patch ID and normalized bytes. Latin-1 keeps one
// code unit per byte, including CR, binary patches and Git's quoted path headers.
const indexLine = pythonRegex(String.raw`^index [0-9a-f]+\.\.[0-9a-f]+(?: [0-7]+)?\n`, "gm");
const hunk = pythonRegex(String.raw`^@@ -[0-9]+(,[0-9]+)? \+[0-9]+(,[0-9]+)? @@`, "gm");
const flags =
  "--no-ext-diff --no-textconv --no-color --no-renames --binary --full-index --src-prefix=a/ --dst-prefix=b/ --unified=3 --submodule=short --ignore-submodules=none";

function shownPath(key: string) {
  let path = "";
  for (const ch of surrogateEscapeDecode(Buffer.from(key, "latin1"))) {
    const code = ch.codePointAt(0) ?? 0;
    path += code >= 0xdc80 && code <= 0xdcff ? "\\x" + (code - 0xdc00).toString(16) : ch;
  }
  return path;
}

function patch(rc: RC, git: rev.Git, range: Range) {
  const files = new Map<string, string>();
  const diff = git(["diff", ...flags.split(" "), range.base, range.head, "--"]);
  if (diff.code !== 0) throw new Defer("cap patch diff");
  const bytes = Buffer.from(diff.stdoutBytes).toString("latin1");
  if (!bytes) return { id: "", normalized: "", files };
  const id = verbatimPatchId(rc, bytes);
  const normalized = bytes.replace(indexLine, "").replace(hunk, "@@ -0$1 +0$2 @@");
  for (const section of ("\n" + normalized.slice(0, -1)).split("\ndiff --git ").slice(1)) {
    const end = section.indexOf("\n");
    const header = section.slice(0, end);
    const path = header.slice(2, (header.length - 1) / 2);
    const key = header === "a/" + path + " b/" + path ? path : header;
    files.set(key, section.slice(end + 1));
  }
  return { id, normalized, files };
}

function patchRefusal(rc: RC, git: rev.Git, old: Range, next: Range, close: string) {
  const before = patch(rc, git, old);
  const after = patch(rc, git, next);
  if (before.id === after.id && before.normalized === after.normalized)
    return { reason: "post-cap-range-ineligible", action: close };
  const keys = new Set([...before.files.keys(), ...after.files.keys()]);
  const paths = [...keys]
    .filter((k) => before.files.get(k) !== after.files.get(k))
    .sort()
    .map(shownPath)
    .join(", ");
  const prefix = paths ? "the PR patch changed after the cap (" + paths + "), so " : "";
  return { reason: "post-cap-patch-changed", action: prefix + close };
}

export function afterRebase(
  rc: RC,
  git: rev.Git,
  ref: string,
  seen: rev.CapHistory,
  base: string,
  head: string,
  command: Input["command"],
): ReturnType<typeof updateRange> {
  const old = { base: String(seen.final.base), head: String(seen.final.head) };
  // Resolve fallible patch reads before the first writing replay. Keep missing
  // object recovery ahead of those reads, as in VersionObservation.
  let refusal: ReturnType<typeof patchRefusal> | undefined;
  const readPatch = () =>
    (refusal ??= patchRefusal(rc, git, old, { base, head }, command("--close-and-redesign")));
  const observe: rev.Git = (args, input) => {
    if (args[0] === "merge-tree") readPatch();
    return git(args, input);
  };
  const observation = new c.VersionObservation(observe, rc.pre.repoDir, ref);
  const result = observation.transition(seen.final, base, head, { allowUnionConflict: true });
  if (result.error) {
    const { missing, endpoints, recovery } = result.error;
    const retry = command("--base", base, "--head", head).slice("run ".length);
    return {
      reason: "post-cap-range-unavailable",
      action: `missing ${missing} for ${endpoints.join(" ")}; ${recovery}; retry ${retry}`,
    };
  }
  if (
    !result.headMoved ||
    (result.kind !== "base-update-preserving-patch" && result.kind !== "base-update-union-conflict")
  )
    return readPatch();
  if (typeof seen.final.implementer !== "string") throw new Defer("cap author name");
  return updateRange(rc, seen, base, head);
}
