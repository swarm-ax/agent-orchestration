import { randomBytes } from "node:crypto";
import { closeSync, constants, openSync, renameSync, unlinkSync, writeSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

import { strip } from "../../core/yaml.ts";
import { markWrite } from "../../slice-router/wrote.ts";
import { action, deferNow, handled, type SelectionResult } from "../selection/types.ts";
import { lexical, parseArgs, pathArg, pathFlag } from "./args.ts";
import { codexListing } from "./codex-listing.ts";
import {
  conversation,
  coverage,
  dump,
  readPages,
  t3Rows,
  UNREADABLE,
  type Fault,
  type Json,
} from "./listing.ts";
import {
  nonAscii,
  requireSnapshotHost,
  requireUnicodeStdout,
  type BoardEnv,
} from "./snapshot-host.ts";

const VALUED = ["--from", "--out"];
const PATHS = ["--out"];
const USAGE = "usage: orch.py snapshot [options]";
const UNWRITABLE = "provide readable harness input and a writable --out file";
const failed = (decision: string): SelectionResult =>
  handled(1, ["error: 1 problem(s); action: " + decision]);

/**
 * `core._atomic_text`: a private temp file beside the target, then a rename over it. The temp file
 * is mode 0600 (as `mkstemp` makes it) and is removed when anything fails. False means an OSError.
 */
export function writeAtomic(path: string, text: string): boolean {
  const temp = join(dirname(path), ".orch-" + randomBytes(6).toString("hex"));
  let fd: number | undefined;
  try {
    fd = openSync(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
    const bytes = Buffer.from(text);
    for (let done = 0; done < bytes.length;) done += writeSync(fd, bytes, done);
    closeSync(fd);
    fd = undefined;
    markWrite(path);
    renameSync(temp, path);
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

type Listing = { rows: Json[]; notes: string[]; reach: string | undefined };

function snapshotListing(harness: string, paths: string[]): Listing | Fault {
  if (harness === "codex") return codexListing(paths);
  const pages = readPages(paths);
  if ("fault" in pages) return pages;
  return { rows: t3Rows(pages, true), notes: [], reach: coverage(pages) };
}

export function runSnapshotCommand(argv: readonly string[], env: BoardEnv): SelectionResult {
  const parsed = parseArgs(argv, VALUED, [], PATHS);
  const listings = parsed.positionals;
  const harness = parsed.flags.get("--from");
  const t3 = harness === "t3" && listings.length > 0;
  requireSnapshotHost(env, parsed, t3);
  const out = pathFlag(parsed, "--out");
  if (t3 && out !== undefined) {
    if (nonAscii(out)) return deferNow("path form needs Python");
    if (strip(out) === "") return deferNow("empty path is an argparse error");
  }
  if (typeof harness === "string" && !["t3", "codex"].includes(harness))
    return deferNow("harness choice needs argparse");
  if (listings.length === 0)
    return handled(
      2,
      [],
      `${USAGE}\norch.py snapshot: error: the following arguments are required: LISTING\n`,
    );
  if (typeof harness !== "string")
    return handled(1, [action("pass --from for a supported snapshot adapter")]);
  // `resolve` folds `..` before a link is followed; Python does not.
  if (listings.some((file) => lexical.test(pathArg(file)) || (t3 && nonAscii(file))))
    return deferNow("path form needs Python");
  const listing = snapshotListing(
    harness,
    listings.map((file) => resolve(env.cwd, pathArg(file))),
  );
  if ("fault" in listing) return failed(listing.fault === UNREADABLE ? UNWRITABLE : listing.fault);
  return emitSnapshot(env, harness, out, listing);
}

function emitSnapshot(
  env: BoardEnv,
  harness: string,
  out: string | undefined,
  listing: Listing,
): SelectionResult {
  const t3 = harness === "t3";
  const { threads, notes: validationNotes } = conversation(listing.rows, t3);
  const notes = [...listing.notes, ...validationNotes];
  const data: Json = { threads };
  const { reach } = listing;
  if (reach !== undefined && (reach !== "open" || notes.length === 0))
    data.listing = { harness, coverage: reach };
  const payload = dump(data) + "\n";
  if (nonAscii(payload)) {
    if (!t3) return deferNow("non-ASCII text needs Python");
    if (out === undefined) requireUnicodeStdout(env.env ?? process.env);
  }
  if (out === undefined) {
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
