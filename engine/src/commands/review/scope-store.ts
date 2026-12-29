import { mkdirSync } from "node:fs";
import { dirname } from "node:path";

import { pythonRegex } from "../../parity/regex.ts";
import { cleanRef } from "../../projection/clean-ref.ts";
import { plainLabel, refIdentity, safeRef } from "../ledger/attempt.ts";
import { appendPreflight, ledgerPath } from "../ledger/store.ts";
import type { CommandResult } from "../shared/result.ts";
import { reviewEntries } from "./ledger-read.ts";
import * as h from "./node-round-helpers.ts";
import { rereadOnce } from "./read-journal.ts";
import { reviewLine, reviewWriter } from "./review-append.ts";
import { underReviewsLock } from "./reviews-lock.ts";

type Receipt = Record<string, string> & {
  repo: string;
  ref: string;
  base: string;
  head: string;
  role: string;
  family: string;
};

/** The only new spellings answered here: ASCII words one space apart. */
const WORDS = pythonRegex(String.raw`^[A-Za-z][A-Za-z0-9_-]*(?: [A-Za-z0-9_-]+)*\Z`);
/**
 * Python reads `a-pull-b` as a flattened forge URL and takes `item` for no ref at all: a repeat
 * does not find the first receipt, and forge rows can hold it.
 */
const UNPROVEN = pythonRegex(String.raw`pull|issue|merge_request|^item\Z`, "i");

const names = (name: unknown, raw: string, key: string): boolean =>
  h.isStr(name) && (name === raw || cleanRef(name) === key);

/**
 * `raw` is the spelling as typed. Another label that names it, or cleans to the same key, is left
 * to Python's identity rules.
 */
function prior(path: string, row: Receipt, raw: string) {
  let seen = false;
  let conflict = false;
  for (const [, entry] of reviewEntries(path, { strict: true, validate: true })) {
    const id = entry.get("ref_identity");
    const local: unknown = id instanceof Map ? id.get("local_id") : undefined;
    const label = entry.get("ref");
    if (label !== row.ref) {
      if ([label, local].some((name) => names(name, raw, row.ref))) return "identity";
      continue;
    }
    if (
      entry.get("repo") !== row.repo ||
      !(id instanceof Map) ||
      id.size !== 4 ||
      id.get("version") !== 1 ||
      id.get("kind") !== "local" ||
      id.get("namespace") !== row.repo ||
      local !== raw ||
      entry.has("ref_shadow")
    )
      return "identity";
    if (
      entry.get("event") !== "implementation" ||
      entry.get("base") !== row.base ||
      entry.get("head") !== row.head
    )
      continue;
    if (seen) return "multiple";
    seen = true;
    conflict = Object.entries(row).some(([key, value]) => entry.get(key) !== value);
  }
  return conflict ? "conflict" : seen ? "repeat" : "new";
}

export function recordScope(
  path: string,
  config: h.RoundAssets,
  env: h.Env,
  typed: Receipt,
  now: unknown,
  lines: string[],
): CommandResult {
  // Python files a label under `_clean_ref` and keeps it as typed in the identity. Anything that may
  // name a forge item, a path or a number stays with Python's claim and plan rules.
  const raw = typed.ref;
  const clean = cleanRef(raw) ?? "";
  const known = safeRef(raw) || (WORDS.test(raw) && plainLabel(raw, clean));
  if (!known || UNPROVEN.test(clean)) return { status: "defer", reason: "scope non-local ref" };
  const row = { ...typed, ref: clean };
  const ok = {
    status: "handled" as const,
    exitCode: 0,
    stdout: [
      `implementation receipt: ${row.ref} ${row.base}..${row.head}; ${row.role} ${row.family}`,
      ...lines,
      "",
    ].join("\n"),
    stderr: "",
  };
  const error = (message: string) => ({
    status: "handled" as const,
    exitCode: 1,
    stdout: `action: ${message}\n`,
    stderr: "",
  });
  const conflict =
    "use the original effective author for this range or reconcile its scope receipt";
  try {
    const real = ledgerPath(path, true);
    const state = rereadOnce(() => prior(real, row, raw));
    if (state === "identity") return { status: "defer", reason: "scope receipt identity" };
    if (state === "multiple") return { status: "defer", reason: "scope receipt multiple" };
    const version = h.installedVersion();
    const write = reviewWriter(real, config, { env, skillVersion: version });
    const event = { ...row, ts: h.nowIso(now), ref_identity: refIdentity(row.repo, raw) };
    write.check();
    appendPreflight(real);
    reviewLine(event, { host: "dry", key: "0".repeat(32), version });
    try {
      mkdirSync(dirname(real), { recursive: true });
      return underReviewsLock(real, undefined, () => {
        const current = rereadOnce(() => prior(real, row, raw));
        if (current === "repeat") return ok;
        if (current === "conflict") return error(conflict);
        if (current !== "new")
          return error("reconcile conflicting scope author receipts for the current range");
        write(event, () => undefined);
        return ok;
      });
    } catch {
      return error("restore access to the implementation ledger");
    }
  } catch {
    return { status: "defer" as const, reason: "scope ledger preflight" };
  }
}
