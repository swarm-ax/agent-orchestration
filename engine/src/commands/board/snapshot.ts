import { randomBytes } from "node:crypto";
import {
  closeSync,
  constants,
  fchmodSync,
  openSync,
  renameSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";

import { markAtomicWrite, markLock } from "../../slice-router/wrote.ts";
import { action, deferNow, handled, type SelectionResult } from "../selection/types.ts";
import { lexical, pathArg, pathFlag } from "./args.ts";
import { conversation, dump, UNREADABLE, type Json } from "./listing.ts";
import { snapshotArgs } from "./snapshot-args.ts";
import {
  nonAscii,
  printable,
  requireSnapshotHost,
  requireUnicodeStdout,
  type BoardEnv,
} from "./snapshot-host.ts";
import { snapshotListing, type Listing } from "./snapshot-listing.ts";

const UNWRITABLE = "provide readable harness input and a writable --out file";
const failed = (decision: string): SelectionResult =>
  handled(1, ["error: 1 problem(s); action: " + decision]);

/**
 * `core._atomic_text`: a private temp file beside the target, then a rename over it. The temp file
 * is mode 0600 (as `mkstemp` makes it) and is removed when anything fails. False means an OSError.
 */
export function writeAtomic(path: string, text: string, mode = 0o600, exactMode = false): boolean {
  markLock();
  const temp = join(dirname(path), ".orch-" + randomBytes(6).toString("hex"));
  let fd: number | undefined;
  try {
    fd = openSync(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, mode);
    const bytes = Buffer.from(text);
    for (let done = 0; done < bytes.length;) done += writeSync(fd, bytes, done);
    if (exactMode) fchmodSync(fd, mode);
    closeSync(fd);
    fd = undefined;
    markAtomicWrite(path, () => renameSync(temp, path));
    return true;
  } catch {
    if (fd !== undefined) closeSync(fd);
    try {
      unlinkSync(temp);
    } catch {
      // The temp file was never created.
    }
    return false;
  }
}

/** Marked unlink for callers outside the `parity/no-unguarded-write` exemption list. */
export function removeMarkedFile(path: string): boolean {
  try {
    markAtomicWrite(path, () => unlinkSync(path));
    return true;
  } catch {
    return false;
  }
}

export function runSnapshotCommand(argv: readonly string[], env: BoardEnv): SelectionResult {
  const parsed = snapshotArgs(argv, env.env ?? process.env);
  if (!("flags" in parsed)) return parsed;
  const listings = parsed.positionals;
  const harness = parsed.flags.get("--from");
  const t3 = harness === "t3";
  const max = requireSnapshotHost(env, parsed, t3);
  const out = pathFlag(parsed, "--out");
  if (t3 && out !== undefined && nonAscii(out)) return deferNow("path form needs Python");
  if (typeof harness !== "string")
    return handled(1, [action("pass --from for a supported snapshot adapter")]);
  // `resolve` folds `..` before a link is followed; Python does not.
  if (listings.some((file) => lexical.test(pathArg(file)) || (t3 && nonAscii(file))))
    return deferNow("path form needs Python");
  const listing = snapshotListing(
    harness,
    listings.map((file) => resolve(env.cwd, pathArg(file))),
    max,
  );
  if ("fault" in listing) return failed(listing.fault === UNREADABLE ? UNWRITABLE : listing.fault);
  return emitSnapshot(env, harness, out, listing, max);
}

function emitSnapshot(
  env: BoardEnv,
  harness: string,
  out: string | undefined,
  listing: Listing,
  max: number,
): SelectionResult {
  const t3 = harness === "t3";
  const { threads, notes: validationNotes } = conversation(listing.rows, t3, max);
  const notes = [...listing.notes, ...validationNotes];
  const data: Json = { threads };
  const { reach } = listing;
  if (reach !== undefined && (reach !== "open" || notes.length === 0))
    data.listing = { harness, coverage: reach };
  const payload = dump(data) + "\n";
  if (out === undefined) {
    const vars = env.env ?? process.env;
    if (!t3) printable(payload, vars);
    else if (nonAscii(payload)) requireUnicodeStdout(vars);
    const lines = [
      ...notes.map((note) => "note: " + note),
      action("use the normalized JSON with tick --snapshot"),
    ];
    return { kind: "handled", exitCode: 0, stdout: payload, stderr: lines.join("\n") + "\n" };
  }
  if (lexical.test(out) || (harness === "codex" && nonAscii(out)))
    return deferNow("path form needs Python");
  if (!writeAtomic(resolve(env.cwd, out), payload)) return failed(UNWRITABLE);
  const lines = [
    ...notes.map((note) => "note: " + note),
    action("run tick --snapshot with the saved snapshot"),
  ];
  return handled(0, lines);
}
