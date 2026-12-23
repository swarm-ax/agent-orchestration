// L3 of #617 (CRA #1329 P2-1): `followRound`, what the Node router runs for `review-round` under an
// opted-in engine. It reads the ledger, repository, ref and run the way Python's argparse and
// `_log_repo` do, marks the ledger, lets Python run, and bridges what Python appended. Anything it
// could read otherwise returns `undefined` before Python starts, so `main` runs Python alone as it
// does today. A stand-in for Python appends the rows Python would.
import assert from "node:assert/strict";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { listRecentPrLineage, openStateStore } from "../../state-store/entry.ts";
import { gitEnv, temp } from "../landing/forge/merged-lineage-harness.process.test.ts";
import type { Row } from "./entry.ts";
import { followRound } from "./follow-round.ts";
import { gitIn, pr, v4 } from "./round-e2e-harness.process.test.ts";

const UNPORTED =
  "lineage: round not certified (the review options are not ported); Python's round stands without its certified blobs\n";

function fixture(name: string, assets = "") {
  const checkout = pr(name);
  const home = join(temp, `${name}-home`);
  mkdirSync(home);
  const assetsFile = join(home, "assets.yaml");
  writeFileSync(assetsFile, assets);
  const stateDb = v4(`${name}.sqlite`);
  const env: Record<string, string> = {
    ...gitEnv,
    HOME: home,
    AGENT_ORCHESTRATION_ASSETS: assetsFile,
    AO_DAEMON_STATE_STORE: stateDb,
  };
  const log = { calls: [] as (readonly string[])[], stderr: "" };
  const ctx = (over: Record<string, string | undefined> = {}) => ({
    env: { ...env, ...over },
    cwd: checkout.cwd,
    read: (path: string) => (existsSync(path) ? readFileSync(path) : undefined),
    stderr: (text: string) => {
      log.stderr += text;
    },
  });
  /** Python's stand-in: it appends `rows` to `ledger` and exits with `rc`. */
  const python =
    (ledger: string, rows: readonly Row[], rc = 0) =>
    (argv: readonly string[]) => {
      log.calls.push(argv);
      appendFileSync(ledger, rows.map((row) => `${JSON.stringify(row)}\n`).join(""));
      return Promise.resolve(rc);
    };
  const closed = (repo: string) => {
    const store = openStateStore(stateDb, { nowMs: 1 });
    try {
      return listRecentPrLineage(store, repo, 0).map((entry) => [entry.prRef, entry.closedHeadSha]);
    } finally {
      store.close();
    }
  };
  return { ...checkout, home, assetsFile, stateDb, log, ctx, python, closed };
}

const round = (repo: string, base: string, head: string): Row => ({
  event: "review-round",
  repo,
  ref: "v1",
  run_id: "r1",
  role: "reviewer",
  base,
  head,
  dirty: false,
  evidence: ["e2e-report"],
  result: "clean",
});
const close = (repo: string): Row => ({
  event: "review-cap",
  repo,
  ref: "v1",
  decision: "close-and-redesign",
});

void test("Python runs once with the same argv, then its rows are bridged and its rc returned", async () => {
  const f = fixture("l3-follow");
  const ledger = join(f.home, "ledger.jsonl");
  const argv = ["--ref", "v1", "--run-id", "r1", "--repo-dir", f.cwd];
  const rows = [round("r", f.base, f.head), close("r")];
  assert.equal(await followRound(argv, f.ctx(), f.python(ledger, rows, 3)), 3);
  assert.deepEqual(f.log.calls, [["review-round", ...argv]]);
  // The review options are not ported, so the clean round says so; the close still closes.
  assert.deepEqual([f.log.stderr, f.closed("r")], [UNPORTED, [["v1", f.head]]]);
});

void test("--repo-name, --ledger and --assets are read as Python reads them", async () => {
  const f = fixture("l3-flags");
  const other = join(f.home, "other");
  mkdirSync(other);
  writeFileSync(join(other, "assets.yaml"), "");
  const ledger = join(f.home, "explicit.jsonl");
  const named = ["--ref=v1", "--repo-name", "r2", "--ledger", ledger];
  assert.equal(
    await followRound(named, f.ctx(), f.python(ledger, [round("r2", f.base, f.head), close("r2")])),
    0,
  );
  // Without --ledger, the ledger is the one beside --assets. Without --run-id, no round is judged,
  // and each close takes its newest round's range.
  const beside = join(other, "ledger.jsonl");
  const assets = ["--ref", "v1", "--repo", "r3", `--assets=${join(other, "assets.yaml")}`];
  assert.equal(
    await followRound(
      assets,
      f.ctx(),
      f.python(beside, [round("r3", f.base, f.head), close("r3")]),
    ),
    0,
  );
  assert.deepEqual(
    [f.log.stderr, f.closed("r2"), f.closed("r3")],
    ["", [["v1", f.head]], [["v1", f.head]]],
  );
});

void test("anything Python could read otherwise leaves the round to Python alone", async () => {
  const f = fixture("l3-doubt");
  const aliased = fixture("l3-alias", "preferences:\n  ledger:\n    repo_aliases:\n      old: r\n");
  const remote = fixture("l3-remote");
  gitIn(remote.cwd, "remote", "set-url", "origin", "file:///srv/git/r.git");
  const ledger = join(f.home, "ledger.jsonl");
  const plain = ["--ref", "v1", "--run-id", "r1"];
  const argvs: readonly (readonly string[])[] = [
    [],
    ["--ref"],
    ["--ref", "--run-id", "r1"],
    ["--ref", "github.com/o/r#12"],
    ["--ref", "https://github.com/o/r/pull/12"],
    ["--ref", "12"],
    ["--ref", " v1"],
    ["--ref", "v1", "--ref", "v2"],
    ["--re", "v1"],
    [...plain, "--run=r2"],
    [...plain, "--"],
    [...plain, "--repo", "r", "--repo-name", "r"],
    [...plain, "--repo", ""],
    [...plain, "--repo", "o/r"],
    [...plain, "--repo-dir", join(f.cwd, "src")],
    [...plain, "--repo-dir", join(f.cwd, "missing")],
    [...plain, "--repo-dir", "~/r"],
    [...plain, "--assets", "~/assets.yaml"],
    [...plain, "--ledger", "-x"],
    [...plain, "--brief"],
    [...plain, "--text-only"],
  ];
  for (const argv of argvs)
    assert.equal(await followRound(argv, f.ctx(), f.python(ledger, [])), undefined, argv.join(" "));
  for (const over of [
    { AO_NO_DAEMON: "1" },
    { AO_ENGINE: "python" },
    { AO_DAEMON_STATE_STORE: undefined },
    { AO_DAEMON_STATE_STORE: "" },
  ])
    assert.equal(await followRound(plain, f.ctx(over), f.python(ledger, [])), undefined);
  for (const other of [aliased, remote])
    assert.equal(await followRound(plain, other.ctx(), other.python(ledger, [])), undefined);
  assert.deepEqual(
    [f.log, aliased.log, remote.log],
    [
      { calls: [], stderr: "" },
      { calls: [], stderr: "" },
      { calls: [], stderr: "" },
    ],
  );
  assert.equal(existsSync(ledger), false);
});

void test("a bridge that cannot record leaves Python's rc and says so on stderr", async () => {
  const f = fixture("l3-broken");
  const ledger = join(f.home, "ledger.jsonl");
  const broken = join(f.home, "not-a-store.sqlite");
  writeFileSync(broken, "not sqlite\n");
  const rows = [{ ...round("r", f.base, f.head), result: "findings" }, close("r")];
  const ctx = f.ctx({ AO_DAEMON_STATE_STORE: broken });
  assert.equal(
    await followRound(["--ref", "v1", "--run-id", "r1"], ctx, f.python(ledger, rows, 0)),
    0,
  );
  assert.ok(f.log.stderr.startsWith("lineage: redesign close not recorded ("), f.log.stderr);
  assert.deepEqual(f.closed("r"), []);
});

void test("a close Python records under another spelling of the ref is left alone (fail-closed)", async () => {
  // Python's cap decision records the ref its history spells, which may differ from --ref.
  const f = fixture("l3-spelling");
  const ledger = join(f.home, "ledger.jsonl");
  const forge = (row: Row): Row => ({ ...row, ref: "github.com/o/r#12" });
  const rows = [forge(round("r", f.base, f.head)), forge(close("r"))];
  assert.equal(await followRound(["--ref", "v1"], f.ctx(), f.python(ledger, rows)), 0);
  assert.deepEqual([f.log.stderr, f.closed("r")], ["", []]);
});

void test("a stderr that throws after Python ran still returns Python's rc", async () => {
  const f = fixture("l3-stderr");
  const ledger = join(f.home, "ledger.jsonl");
  const rows = [round("r", f.base, f.head), close("r")];
  const ctx = {
    ...f.ctx(),
    stderr: () => {
      throw new Error("EPIPE");
    },
  };
  assert.equal(
    await followRound(["--ref", "v1", "--run-id", "r1"], ctx, f.python(ledger, rows, 4)),
    4,
  );
  assert.deepEqual(f.closed("r"), [["v1", f.head]]);
});
