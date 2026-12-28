// Shared by the review-only-*.process.test.ts files, split to stay well under the per-file CI deadline.
// `--ref` without `--target` keeps a flattened policy ref. Unrelated host history must not make it
// defer, and no row that Python could read for the subject may be skipped (#617 C1-B4).
import assert from "node:assert/strict";
import { readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { landCheckCmd } from "./entry-p9b.ts";
import {
  appendRow,
  cleanRow,
  git,
  makeAdapter,
  makeRepoFixture,
  runPy,
} from "./node-compositor-fixture.test.ts";

export const absent = "1".repeat(40);
type Row = Record<string, unknown>;
export const WITNESSES = ["base", "head", "old_base", "old_head", "delta_from", "candidate_parent"];

type Fixture = ReturnType<typeof makeRepoFixture> &
  Readonly<{
    path: string;
    target: string;
    args: readonly string[];
    local: string;
    clean: Row;
    options: Parameters<typeof landCheckCmd>[1];
  }>;

export function setup(t: TestContext, path = "org/demo", policy = "- Merge-queue: on\n"): Fixture {
  const fx = makeRepoFixture(`## Orchestration\n- Repo-name: demo\n${policy}`);
  t.after(() => rmSync(fx.dir, { recursive: true, force: true }));
  git(fx.repo, ["remote", "set-url", "origin", `https://github.com/${path}.git`]);
  writeFileSync(
    fx.assets,
    "preferences:\n  review:\n    cross_family_high_risk: false\n" +
      "  ledger:\n    repo_aliases:\n      old-demo: demo\n",
  );
  const target = `github.com/${path}#17`;
  const args = ["--ref", target, "--repo-name", "demo", "--repo", fx.repo];
  args.push("--base", fx.base, "--head", fx.head, "--risk", "low", "--assets", fx.assets);
  const local = git(fx.repo, ["commit-tree", fx.base + "^{tree}", "-m", "local witness"]);
  const clean = cleanRow(target, fx.base, fx.head, "review-17");
  return { ...fx, path, target, args, local, clean, options: { cwd: fx.repo, env: fx.env } };
}

export function other(ref: string, repo?: string, extra: Row = {}): Row {
  const row: Row = { event: "dispatch-check", ref, ts: "2026-12-24T10:00:00Z", ...extra };
  if (repo !== undefined) row["repo"] = repo;
  return row;
}
export const review = {
  event: "review-round",
  result: "blocking",
  dirty: false,
  run_id: "other-1",
};

export function ledger(fx: Fixture, name: string, rows: readonly Row[]): string {
  const state = join(fx.dir, "state");
  // A merge leaves its marker beside the ledger, and it must not decide the next call.
  for (const file of readdirSync(state))
    if (file !== "assets.yaml") rmSync(join(state, file), { recursive: true });
  const path = join(state, name);
  writeFileSync(path, "");
  for (const row of rows) appendRow(path, row);
  return path;
}

/** The rows a call adds to its ledger, without their time and random key. */
function appended(path: string, skip: number): Row[] {
  const lines = readFileSync(path, "utf8").trim().split("\n").slice(skip);
  return lines.map((line) => ({ ...(JSON.parse(line) as Row), ts: "", idempotency_key: "" }));
}

/** Python's answer, once the engine gave the same one and wrote the same ledger rows. */
export function samePython(
  fx: Fixture,
  rows: readonly Row[],
  flags: readonly string[] = [],
): ReturnType<typeof runPy> {
  const py = ledger(fx, "py.jsonl", rows);
  const expected = runPy([...fx.args, ...flags, "--ledger", py], fx.repo, fx.env);
  const written = appended(py, rows.length);
  const ts = ledger(fx, "ts.jsonl", rows);
  rmSync(join(fx.dir, "receipt.json"), { force: true });
  assert.deepEqual(
    landCheckCmd([...fx.args, ...flags, "--ledger", ts], fx.options),
    { status: "handled", ...expected, stdout: expected.stdout.replaceAll(py, ts) },
    JSON.stringify(rows[0]),
  );
  assert.deepEqual(appended(ts, rows.length), written, JSON.stringify(rows[0]));
  return expected;
}
export const matchesPython = (
  fx: Fixture,
  rows: readonly Row[],
  flags: readonly string[] = [],
): number => samePython(fx, rows, flags).exitCode;

/** A silent delegation: the same ledger bytes and no new file, so no lock and no receipt. */
export function defers(
  fx: Fixture,
  row: Row,
  reason: string | string[],
  flags: readonly string[] = [],
): void {
  for (const rows of [[row], [row, fx.clean]]) {
    const ts = ledger(fx, "ts.jsonl", rows);
    const bytes = readFileSync(ts);
    const names = readdirSync(fx.dir, { recursive: true, encoding: "utf8" }).sort();
    const actual = landCheckCmd([...fx.args, ...flags, "--ledger", ts], fx.options);
    assert.equal(actual.status, "defer", JSON.stringify(row));
    assert.ok([reason].flat().includes(actual.reason), actual.reason + JSON.stringify(row));
    assert.deepEqual(readFileSync(ts), bytes);
    assert.deepEqual(readdirSync(fx.dir, { recursive: true, encoding: "utf8" }).sort(), names);
  }
}

export function deferredOrPython(
  fx: Fixture,
  rows: readonly Row[],
  flags: readonly string[],
): void {
  const ts = ledger(fx, "ts.jsonl", rows);
  rmSync(join(fx.dir, "receipt.json"), { force: true });
  const actual = landCheckCmd([...fx.args, ...flags, "--ledger", ts], fx.options);
  if (actual.status !== "defer") matchesPython(fx, rows, flags);
}

type Path = Readonly<{ flags: readonly string[]; merge: readonly string[]; merged: number }>;
/**
 * The review-only path, and the same call through an adapter that proves `--target`. `merge` is the
 * path's `--operation merge` call and `merged` its exit code with a clean review: only `--target`
 * can prove a merge. A receipt cannot be written together with an operation.
 */
export function paths(fx: Fixture): readonly Path[] {
  const range = { repo: `github.com/${fx.path}`, target: fx.target, base: fx.base, head: fx.head };
  const forge = { ...range, base_ref: "main", draft: false, merge_queue: true };
  const adapter = makeAdapter(
    join(fx.dir, "adapter"),
    `print(json.dumps({"read": json.loads(${JSON.stringify(JSON.stringify(forge))}), ` +
      `"status": {"status": "not admitted"}, ` +
      `"queue": {"status": "pending"}}[req["operation"]]))`,
  );
  const receipt = join(fx.dir, "receipt.json");
  const target = ["--target", fx.target, "--adapter", adapter];
  const operation = ["--operation", "merge"];
  return [
    { flags: [], merge: operation, merged: 3 },
    { flags: [...target, "--write-receipt", receipt], merge: [...target, ...operation], merged: 0 },
  ];
}

/** One test per URL of another repository's item, answered natively exactly as Python. */
export function staysNative(refs: readonly string[]): void {
  for (const ref of refs) {
    void test(`another repository's ${ref} without local commits stays native`, (t) => {
      const fx = setup(t);
      const ranged = { base: absent, head: absent };
      for (const { flags, merge, merged } of paths(fx))
        for (const extra of [
          { ...review, ...ranged },
          { event: "implementation", ...ranged },
          {},
        ]) {
          const row = other(ref, "swarmready", extra);
          assert.equal(matchesPython(fx, [row, fx.clean], flags), 0);
          assert.equal(matchesPython(fx, [row, fx.clean], merge), merged);
          // Holding on the missing review shows that the merge call reads the ledger.
          assert.equal(matchesPython(fx, [row], merge), 3);
        }
    });
  }
}

export const ELSEWHERE = [
  "https://gitlab.com/other/swarmready/-/merge_requests/17",
  "https://codeberg.org/other/swarmready/pulls/17",
  "https://github.com/other/swarmready/issues/17",
  "https://github.com/other/swarmready/pull/17",
  // Longer than the 64 characters a short ref label may have.
  "https://github.com/other/swarmready/pull/17#issuecomment-1234567890",
];
// Only a plain host name proves which forge a URL names.
const OPAQUE = ["unverified ref identity", "legacy URL identity", "legacy project identity"];
/** One test per URL authority that is not a plain host name. */
export function neverForeign(authorities: readonly string[]): void {
  for (const authority of authorities) {
    void test(`a URL on the authority "${authority}" is never proved foreign`, (t) => {
      const fx = setup(t);
      const ranged = { base: absent, head: absent };
      for (const { flags, merge } of paths(fx))
        for (const tail of ["", "#issuecomment-12345678901234567890"])
          for (const extra of [
            { ...review, ...ranged },
            { event: "implementation", ...ranged },
            { event: "implementation" },
            {},
          ])
            for (const call of [flags, merge]) {
              const ref = `https://${authority}/org/demo/pull/17${tail}`;
              defers(fx, other(ref, "swarmready", extra), OPAQUE, call);
            }
    });
  }
}

// The subject's own rows (#617 C1-B5b): `select` and its receipts store the flattened ref.
export const FLAT = "github.com-org-demo#17";
// Strata 05 (plain) and 17 (`--operation merge`) of the C1 measurement.
export const MERGE = ["--operation", "merge"];
export const identity = (path = "org/demo", item = "17", extra: Row = {}): Row => ({
  version: 1,
  kind: "pr",
  authority: "github.com",
  repo_path: path,
  item_id: item,
  proof: { fetch: "github.com/" + path },
  ...extra,
});
export const own = (event: string, ref_identity: unknown = identity(), extra: Row = {}): Row =>
  other(FLAT, "demo", { event, ref_identity, ...extra });
