import { randomBytes } from "node:crypto";
import { closeSync, constants, openSync, renameSync, unlinkSync, writeSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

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
import { requireRealHost } from "./refusals.ts";
import { absent, requireQuietHost, type BoardEnv } from "./sandbox.ts";

const VALUED = ["--from", "--out"];
const PATHS = ["--out"];
const USAGE = "usage: orch.py snapshot [options]";
const UNWRITABLE = "provide readable harness input and a writable --out file";
const nonAscii = (text: string) => Buffer.byteLength(text) !== text.length;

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

function snapshotListing(
  harness: string,
  paths: string[],
): { rows: Json[]; notes: string[]; reach: string | undefined } | Fault {
  if (harness === "codex") return codexListing(paths);
  const pages = readPages(paths);
  if ("fault" in pages) return pages;
  return { rows: t3Rows(pages), notes: [], reach: coverage(pages) };
}

export function runSnapshotCommand(argv: readonly string[], env: BoardEnv): SelectionResult {
  const parsed = parseArgs(argv, VALUED, [], PATHS);
  if (absent(resolve(env.cwd, env.assetsPath))) requireQuietHost(env);
  else requireRealHost(env, parsed);
  const listings = parsed.positionals;
  const harness = parsed.flags.get("--from");
  const out = pathFlag(parsed, "--out");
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
  const failed = (decision: string) => handled(1, ["error: 1 problem(s); action: " + decision]);
  // `resolve` folds `..` before a link is followed; Python does not.
  if (listings.some((file) => lexical.test(pathArg(file))))
    return deferNow("path form needs Python");
  const listing = snapshotListing(
    harness,
    listings.map((file) => resolve(env.cwd, pathArg(file))),
  );
  if ("fault" in listing) return failed(listing.fault === UNREADABLE ? UNWRITABLE : listing.fault);
  const { threads, notes: validationNotes } = conversation(listing.rows);
  const notes = [...listing.notes, ...validationNotes];
  const data: Json = { threads };
  const { reach } = listing;
  if (reach !== undefined && (reach !== "open" || notes.length === 0))
    data.listing = { harness, coverage: reach };
  const payload = dump(data) + "\n";
  if (nonAscii(payload)) return deferNow("non-ASCII text needs Python");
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
