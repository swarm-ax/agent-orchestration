import { resolve } from "node:path";

import { action, deferNow, handled, type SelectionResult } from "../selection/types.ts";
import { parseArgs, pathArg, pathFlag } from "./args.ts";
import { readJson } from "./read.ts";
import { absent, requireQuietHost, type BoardEnv } from "./sandbox.ts";

const VALUED = ["--from", "--out"];
const PATHS = ["--out"];
const USAGE = "usage: orch.py snapshot [options]";

/** A T3 listing page with no threads and no further page: `_t3_listing_coverage` is `open`. */
function emptyPage(value: unknown): boolean {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const page = value as Record<string, unknown>;
  const keys = Object.keys(page).sort().join();
  return (
    keys === "nextCursor,threads,total" &&
    page.nextCursor === null &&
    page.total === 0 &&
    Array.isArray(page.threads) &&
    page.threads.length === 0
  );
}

/**
 * `orch.py snapshot` on a host with no assets: the argument refusals, an unreadable T3 listing, and
 * one empty T3 page printed to stdout. Anything that parses real listings or writes `--out` defers.
 */
export function runSnapshotCommand(argv: readonly string[], env: BoardEnv): SelectionResult {
  const parsed = parseArgs(argv, VALUED, [], PATHS);
  requireQuietHost(env);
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
  const first = resolve(env.cwd, pathArg(listings[0] ?? ""));
  if (harness === "t3" && absent(first))
    return handled(1, [
      "error: 1 problem(s); action: provide readable harness input and a writable --out file",
    ]);
  if (harness !== "t3" || out !== undefined || listings.length !== 1 || !emptyPage(readJson(first)))
    return deferNow("listing needs the harness adapter");
  return {
    kind: "handled",
    exitCode: 0,
    stdout: '{"threads": [], "listing": {"harness": "t3", "coverage": "open"}}\n',
    stderr: action("use the normalized JSON with tick --snapshot") + "\n",
  };
}
