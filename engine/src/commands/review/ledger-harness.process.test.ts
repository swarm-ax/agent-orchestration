// The Python oracle for the review ledger reader and `_review_rows`, shared by the reader cases
// (`ledger-read.process.test.ts`) and the random-ledger differential (`ledger-rows.process.test.ts`).
// Ledgers are real files in a temp folder under the runner's TMPDIR; Python reads them inside
// `ledger_snapshot`, as `review-round` does.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after } from "node:test";

import { isDict, isList, PyFloat, type PyJson } from "../landing/forge/py-json.ts";
import { LedgerAccessError, ledgerEntries, MalformedRowError } from "./ledger-read.ts";
import { Defer } from "./report-text.ts";
import { reviewRows } from "./review-rows.ts";

const root = resolve(import.meta.dirname, "../../../..");
export const temp = realpathSync(mkdtempSync(join(resolve(tmpdir()), "ao-review-ledger-")));
after(() => rmSync(temp, { recursive: true, force: true }));

/** A line written as invalid UTF-8. */
export const BAD_UTF8 = "<bad-utf8>";
export type Layout = {
  /** Lines per archive, in archive order; each archive gets the next 16-digit number. */
  readonly archives?: readonly (readonly string[])[];
  /** The active file's lines; `undefined` leaves it absent. */
  readonly active?: readonly string[] | undefined;
  /** Raw text after the last line of the active file (e.g. no trailing newline). */
  readonly tail?: string;
  /** Extra files beside the ledger, by suffix (`.rollup`, `.order`). */
  readonly beside?: readonly string[];
};

const encode = (lines: readonly string[]) =>
  Buffer.concat(
    lines.map((line) =>
      line === BAD_UTF8 ? Buffer.from([0xff, 0x0a]) : Buffer.from(`${line}\n`, "utf8"),
    ),
  );

let made = 0;
/** Writes a ledger in a new folder and returns its path. */
export function ledger(layout: Layout): string {
  const folder = join(temp, `case-${made++}`);
  mkdirSync(folder);
  const path = join(folder, "ledger.jsonl");
  (layout.archives ?? []).forEach((lines, index) => {
    writeFileSync(`${path}.archive-${String(index + 1).padStart(16, "0")}`, encode(lines));
  });
  if (layout.active !== undefined)
    writeFileSync(path, Buffer.concat([encode(layout.active), Buffer.from(layout.tail ?? "")]));
  for (const suffix of layout.beside ?? []) writeFileSync(path + suffix, "{}");
  return path;
}

export type Op = {
  readonly mode: "rows" | "entries";
  readonly path: string;
  readonly repo: string;
  readonly ref: string;
  readonly event: string;
  readonly names: readonly string[];
  readonly aliases: Readonly<Record<string, string>>;
  readonly candidate: string | null;
  readonly validate: boolean;
  /** `strict=False` reads; `strict=True` when absent. */
  readonly strict?: boolean;
};

const reference = String.raw`
import json, sys
sys.path.insert(0, "skills/agent-orchestration/scripts")
import orch
core = orch._review_outcome.args[0]
rounds = orch._sibling_module("orch_review_rounds")
snapshot = orch._sibling_module("orch_ledger_snapshot")

def read(op):
    if op["mode"] == "entries":
        rows = core._ledger.backend(op["path"]).iter_entries(strict=op.get("strict", True), validate=op["validate"])
        return ["entries", [[pos, row] for pos, row in rows if row.get("event") == op["event"]]]
    peers = {}
    rows = rounds._review_rows(core, op["path"], op["repo"], op["ref"], event=op["event"], aliases=op["aliases"],
                               strict=op.get("strict", True), validate=op["validate"], names=set(op["names"]),
                               candidate=op["candidate"], peers=peers)
    return ["rows", rows, [[ref, key, row] for (ref, key), row in peers.items()]]

def run(op):
    try:
        with snapshot.ledger_snapshot(op["path"]):
            return read(op)
    except (OSError, UnicodeError):
        return ["access"]
    except ValueError as exc:
        return ["invalid", str(exc)]
    except Exception as exc:
        return ["crash", type(exc).__name__]

out = []
for op in json.load(sys.stdin):
    try:
        out.append(json.dumps(run(op), allow_nan=False))
    except ValueError:
        out.append(json.dumps(["unjsonable"]))
print("[" + ",".join(out) + "]")
`;

/** The oracle's answer for each op, as JSON text so key order is compared too. */
export function python(ops: readonly Op[]): string[] {
  const result = spawnSync("python3", ["-c", reference], {
    cwd: root,
    encoding: "utf8",
    env: { PATH: process.env.PATH ?? "", AO_NO_DAEMON: "1", PYTHONIOENCODING: "utf-8" },
    input: JSON.stringify(ops),
    maxBuffer: 256 * 1024 * 1024,
  });
  assert.equal(result.status, 0, result.stderr);
  return (JSON.parse(result.stdout) as unknown[]).map((answer) => JSON.stringify(answer));
}

/** A decoded value as JSON data; a float is marked, since the oracle's JSON cannot keep it apart. */
function plain(value: PyJson): unknown {
  if (value instanceof PyFloat) return { float: value.value };
  if (isList(value)) return value.map(plain);
  if (!isDict(value)) return value;
  return Object.fromEntries(Array.from(value, ([key, item]) => [key, plain(item)]));
}

/** The port's answer for one op, `defer` when it declines to decide. */
export function local(op: Op): string {
  try {
    const entries = ledgerEntries(op.path, {
      events: [op.event],
      strict: op.strict ?? true,
      validate: op.validate,
    });
    if (op.mode === "entries")
      return JSON.stringify(["entries", entries.map(([pos, row]) => [pos, plain(row)])]);
    const result = reviewRows(entries, {
      repo: op.repo,
      ref: op.ref,
      event: op.event,
      names: new Set(op.names),
      aliases: new Map(Object.entries(op.aliases)),
      candidate: op.candidate ?? undefined,
      validate: op.validate,
      shadowMatch: (_row, admitted) => admitted,
    });
    if (result.kind === "invalid") return JSON.stringify(["invalid", result.message]);
    const peers = result.peers.map(([ref, run, row]) => [ref ?? null, run ?? null, row]);
    return JSON.stringify(["rows", result.rows, peers]);
  } catch (error) {
    if (error instanceof Defer) return JSON.stringify(["defer"]);
    if (error instanceof LedgerAccessError) return JSON.stringify(["access"]);
    if (error instanceof MalformedRowError) return JSON.stringify(["invalid", error.message]);
    throw error;
  }
}

export const DEFER = JSON.stringify(["defer"]);
export const BASE: Omit<Op, "path"> = {
  mode: "rows",
  repo: "o/r",
  ref: "PR-7",
  event: "review-round",
  names: ["o/r"],
  aliases: { old: "o/r" },
  candidate: "r9",
  validate: false,
};
