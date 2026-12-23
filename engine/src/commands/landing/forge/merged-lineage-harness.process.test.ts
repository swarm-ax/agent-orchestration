// The merged-lineage test harness: a temp git repo with a GitHub origin, the Python key oracle
// (`_log_repo`, `_review_checkout_ref`, `landing_ref_key`, `collect_lineage_metrics`, and a sqlite3
// read of the store), and a clean round that certifies its blobs under its own row's keys.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { after } from "node:test";

import { hermeticRange } from "../../../review-pack/hermetic-git.ts";
import { observeBlobs } from "../../../review-pack/observed-blobs.ts";
import { openStateStore } from "../../../state-store/entry.ts";
import { certifyRound } from "../../review/entry.ts";
import type { LineageWriter, Row } from "../../review/entry.ts";

export const temp = mkdtempSync(join(resolve(tmpdir()), "ao-merged-lineage-"));
after(() => rmSync(temp, { recursive: true, force: true }));
export const gitEnv = {
  PATH: process.env.PATH ?? "",
  HOME: temp,
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
};
const root = resolve(import.meta.dirname, "../../../../..");

/** A checkout: where it is, a file writer, and a commit that returns its id. */
export type Checkout = {
  readonly cwd: string;
  readonly write: (path: string, text: string) => void;
  readonly commit: (message: string) => string;
};

export function repository(name: string): Checkout {
  const cwd = join(temp, name);
  mkdirSync(cwd, { recursive: true });
  const git = (...args: string[]) => {
    const config = ["user.name=T", "user.email=t@example.invalid", "commit.gpgSign=false"];
    const result = spawnSync("git", [...config.flatMap((pair) => ["-c", pair]), ...args], {
      cwd,
      env: gitEnv,
      encoding: "utf8",
    });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  const write = (path: string, text: string) => {
    mkdirSync(dirname(join(cwd, path)), { recursive: true });
    writeFileSync(join(cwd, path), text);
  };
  const commit = (message: string) => {
    git("add", "-A");
    git("commit", "-q", "--allow-empty", "-m", message);
    return git("rev-parse", "HEAD");
  };
  git("init", "-q");
  git("remote", "add", "origin", "https://github.com/o/r.git");
  return { cwd, write, commit };
}

const oracle = String.raw`
import json, sqlite3, sys
sys.path.insert(0, "skills/agent-orchestration/scripts")
import orch
core = orch._review_outcome.args[0]
forge = orch._sibling_module("orch_forge")
lineage = orch._sibling_module("orch_review_lineage")
req = json.load(sys.stdin)
if req["op"] == "keys":
    key = forge.landing_ref_key(core, req["landing"], issues=tuple(req["issues"]))
    refs = [core._review_checkout_ref(req["cwd"], label) for label in req["labels"]]
    print(json.dumps({
        "repo": core._log_repo(None, {}, req["cwd"]),
        "rows": [[ref, key(ref) == req["landing"]] for ref in refs],
        "metrics": lineage.collect_lineage_metrics(req["cwd"], req["base"], req["head"]),
    }))
else:
    db = sqlite3.connect(req["db"])
    db.row_factory = sqlite3.Row
    print(json.dumps({
        "lineage": [dict(r) for r in db.execute("SELECT * FROM pr_lineage ORDER BY repo, pr_ref")],
        "blobs": [dict(r) for r in db.execute(
            "SELECT pr_ref, path, verified_head_sha AS v FROM certified_blobs ORDER BY pr_ref, path")],
    }))
`;

export function python<T>(request: Record<string, unknown>): T {
  const run = spawnSync("python3", ["-c", oracle], {
    cwd: root,
    encoding: "utf8",
    env: { ...gitEnv, PYTHONIOENCODING: "utf-8" },
    input: JSON.stringify(request),
  });
  assert.equal(run.status, 0, run.stderr);
  return JSON.parse(run.stdout) as T;
}

export type Keys = {
  readonly repo: string;
  readonly rows: readonly (readonly [string, boolean])[];
  readonly metrics: { readonly prod_files: string[]; readonly effective_loc: number };
};
export type Stored = {
  readonly lineage: readonly Record<string, string | number>[];
  readonly blobs: readonly Record<string, string>[];
};

export const LANDING = "github.com/o/r#12";
export const ISSUES = ["github.com/o/r#5"];
// Every spelling a review of PR 12 (or its linked issue) can record, and two other PRs.
export const LABELS = [
  "github.com/o/r#12",
  "github.com/O/R#12",
  "https://github.com/o/r/pull/12",
  "12",
  "#12",
  "PR-12",
  "github.com/o/r#5",
  "github.com/o/r#13",
  "https://github.com/o/r/pull/13",
];
export const paths = ["lib/b.ts", "src/a.ts"];

/** The note names exactly `cause`: no temp path, no line break and no control byte (#1604 R1). */
export function assertNote(note: string | undefined, cause: string, label = cause): void {
  const tail = "the merge stands; a follow-up PR starts without this lineage";
  assert.equal(note, `note: PR lineage not recorded (${cause}); ${tail}`, label);
  for (let at = 0; at < note.length; at++) {
    const code = note.charCodeAt(at);
    assert.ok(code >= 0x20 && (code < 0x7f || code > 0x9f), `${label}: control at ${at}`);
  }
  assert.ok(!note.includes(temp), label);
}

/** The row a clean, clean-tree full review of base..head records under these keys. */
export const reviewRow = (repo: string, ref: string, base: string, head: string): Row => ({
  event: "review-round",
  run_id: `run-${ref}`,
  repo,
  ref,
  base,
  head,
  dirty: false,
  result: "clean",
});

export function certify(stateDb: string, cwd: string, row: Row): void {
  const ports = {
    writer: (): LineageWriter => ({ ok: true, store: openStateStore(stateDb, { nowMs: 1 }) }),
    observe: (base: string, head: string) =>
      observeBlobs(hermeticRange(base, head, { cwd, env: gitEnv }), paths),
    nowMs: () => 2,
  };
  const input = { repo: String(row.repo), prRef: String(row.ref), outcome: "clean" } as const;
  const options = { max_rounds: 3, stop_on_regression: false, after_cap_blocking: [] };
  const certified = certifyRound(
    { ...input, row, replayed: false, rows: [[0, row]], options },
    ports,
  );
  assert.deepEqual(certified, { kind: "certified", paths });
}
