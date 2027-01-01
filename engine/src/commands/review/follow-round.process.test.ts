// L3 of #617 (CRA #1329 P2-1): `followRound`, what the Node router runs for `review-round` under an
import assert from "node:assert/strict";
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join, relative } from "node:path";
import { test } from "node:test";

// opted-in engine. It reads the ledger, repository, ref and run the way Python's argparse and
// `_log_repo` do, marks the ledger, lets Python run, and bridges what Python appended. Anything it
// could read otherwise returns `undefined` before Python starts, so `main` runs Python alone as it
// does today. A stand-in for Python appends the rows Python would.
import { PROCESS_HANG_TIMEOUT_MS } from "../../../tooling/process-timeout.fixture.ts";
import {
  listRecentPrLineage,
  openSafeLineageReader,
  openStateStore,
} from "../../state-store/entry.ts";
import { gitEnv, temp } from "../landing/forge/merged-lineage-harness.process.test.ts";
import { runPython } from "./cra5a-fixtures.process.test.ts";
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
  return { ...checkout, home, assetsFile, stateDb, env, log, ctx, python, closed };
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

void test("a repository path links the round under its basename", async () => {
  const f = fixture("l3-path");
  const argv = ["--ref", "v1", "--run-id", "r1", "--repo", "o/r"];
  const rows = [round("r", f.base, f.head), close("r")];
  assert.equal(await followRound(argv, f.ctx(), f.python(join(f.home, "ledger.jsonl"), rows)), 0);
  assert.deepEqual(f.closed("r"), [["v1", f.head]]);
  assert.deepEqual(f.closed("o/r"), []);
});

void test("anything Python could read otherwise leaves the round to Python alone", async () => {
  const f = fixture("l3-doubt");
  const aliased = fixture("l3-alias", "preferences:\n  ledger:\n    repo_aliases:\n      old: r\n");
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
  assert.equal(await followRound(plain, aliased.ctx(), aliased.python(ledger, [])), undefined);
  assert.deepEqual(
    [f.log, aliased.log],
    [
      { calls: [], stderr: "" },
      { calls: [], stderr: "" },
    ],
  );
  assert.equal(existsSync(ledger), false);
});

void test("a file origin lets the bridge follow the same round as Python", async () => {
  const f = fixture("l3-file-origin");
  gitIn(f.cwd, "remote", "set-url", "origin", "file:///srv/git/r.git");
  const argv = ["--self", "--ref", "v1", "--run-id", "r1", "--now", "2026-01-01T00:00:00+00:00"];
  const oracle = join(f.home, "oracle.jsonl");
  const expected = runPython(f.cwd, [...argv, "--ledger", oracle], f.env);
  assert.equal(expected.rc, 0, expected.stdout + expected.stderr);
  const seen: ReturnType<typeof runPython>[] = [];
  const actual = await followRound(argv, f.ctx(), (args) => {
    const result = runPython(f.cwd, args.slice(1), f.env);
    seen.push(result);
    return Promise.resolve(result.rc);
  });
  assert.equal(actual, expected.rc);
  assert.deepEqual(seen, [expected]);
  assert.equal(readFileSync(join(f.home, "ledger.jsonl"), "utf8"), readFileSync(oracle, "utf8"));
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

void test("a `..` after a named component leaves the round to Python alone (l3-r1 F1)", async () => {
  // Python opens the path as given, so the kernel follows `lex/link` before the `..`: its ledger is
  // `actual/twin`. `resolve` drops `link/..` first and would read `lex/twin`, where another process's
  // close of v1 lands meanwhile.
  const f = fixture("l3-dotdot");
  mkdirSync(join(f.home, "actual", "sub"), { recursive: true });
  mkdirSync(join(f.home, "lex"));
  symlinkSync(join(f.home, "actual", "sub"), join(f.home, "lex", "link"));
  const given = `${f.home}/lex/link/../twin`;
  const lexical = join(f.home, "lex", "twin");
  writeFileSync(lexical, "");
  const python = (argv: readonly string[]) => {
    f.log.calls.push(argv);
    appendFileSync(given, `${JSON.stringify(round("r", f.base, f.head))}\n`);
    const theirs = [{ ...round("r", f.base, f.head), run_id: "r7" }, close("r")];
    appendFileSync(lexical, theirs.map((row) => `${JSON.stringify(row)}\n`).join(""));
    return Promise.resolve(0);
  };
  const plain = ["--ref", "v1", "--run-id", "r1"];
  assert.equal(await followRound([...plain, "--ledger", given], f.ctx(), python), undefined);
  // The same rule holds for the assets and the checkout Python opens as given.
  writeFileSync(join(f.home, "actual", "assets.yaml"), "");
  for (const argv of [
    [...plain, "--assets", `${f.home}/lex/link/../assets.yaml`],
    [...plain, "--repo-dir", `${f.cwd}/src/..`],
  ])
    assert.equal(await followRound(argv, f.ctx(), python), undefined, argv.join(" "));
  const env = { AGENT_ORCHESTRATION_ASSETS: `${f.home}/lex/link/../assets.yaml` };
  assert.equal(await followRound(plain, f.ctx(env), python), undefined);
  assert.deepEqual([f.log, f.closed("r")], [{ calls: [], stderr: "" }, []]);
  // A leading `..` climbs from the working directory, which is already physical: it is bridged.
  const ledger = join(f.home, "ledger.jsonl");
  const up = relative(f.cwd, ledger);
  assert.ok(up.startsWith("../"), up);
  const climbing = ["--ledger", up, "--run-id", "r1", "--ref", "v1"];
  const rows = [round("r", f.base, f.head), close("r")];
  assert.equal(await followRound(climbing, f.ctx(), f.python(ledger, rows)), 0);
  assert.deepEqual(f.closed("r"), [["v1", f.head]]);
});

void test("a run that appends nothing leaves the ledger's directory as it was (l3-r1 F3)", async () => {
  // `--help` (or any run that records nothing) appends no row: the bridge opens no lock.
  const f = fixture("l3-quiet");
  const dir = join(f.home, "quiet");
  mkdirSync(dir);
  const silent = (argv: readonly string[]) => (f.log.calls.push(argv), Promise.resolve(0));
  const missing = join(dir, "example");
  const help = ["--ref", "v1", "--ledger", missing, "--help"];
  assert.equal(await followRound(help, f.ctx(), silent), 0);
  assert.deepEqual(readdirSync(dir), []);
  const ledger = join(dir, "ledger.jsonl");
  writeFileSync(ledger, `${JSON.stringify(round("r", f.base, f.head))}\n`);
  const kept = ["--ref", "v1", "--ledger", ledger];
  assert.equal(await followRound(kept, f.ctx(), silent), 0);
  assert.equal(await followRound([...kept, "--run-id", "r1"], f.ctx(), silent), 0);
  assert.deepEqual([readdirSync(dir), f.log.calls.length, f.log.stderr], [["ledger.jsonl"], 3, ""]);
});

void test("a note stderr cannot take loses only itself: the later rows are still bridged (l3-r1 F2)", async () => {
  // The first close has no round before it, so its note goes to a stderr that throws; the second
  // close, after another run's round, still closes v1.
  const f = fixture("l3-lost-note");
  const ledger = join(f.home, "ledger.jsonl");
  const rows = [close("r"), { ...round("r", f.base, f.head), run_id: "r0" }, close("r")];
  const ctx = {
    ...f.ctx(),
    stderr: () => {
      throw new Error("EPIPE");
    },
  };
  assert.equal(await followRound(["--ref", "v1"], ctx, f.python(ledger, rows, 5)), 5);
  assert.deepEqual(f.closed("r"), [["v1", f.head]]);
});

for (const flag of ["--ledger", "--assets"]) {
  for (const name of ["lineage.db", "state.db"]) {
    void test(
      `F1: Python bridge isolates ${flag} from inherited host ${name}`,
      { timeout: PROCESS_HANG_TIMEOUT_MS },
      async () => {
        const f = fixture("l3-" + flag.slice(2) + "-" + name);
        const cfg = join(f.home, ".config", "agent-orchestration");
        const isolated = join(f.cwd, "isolated");
        mkdirSync(cfg, { recursive: true });
        mkdirSync(isolated);
        const ledger = join(isolated, "ledger.jsonl");
        const assets = join(isolated, "assets.yaml");
        writeFileSync(assets, "");
        writeFileSync(join(cfg, "assets.yaml"), "");
        const daemon = join(cfg, "state.db");
        writeFileSync(daemon, "host\n");
        chmodSync(daemon, 0o644);
        const ctx = f.ctx({
          AGENT_ORCHESTRATION_ASSETS: undefined,
          AO_DAEMON_STATE_STORE: join(cfg, name),
        });
        const args = ["--ref", "v1", "--repo", "r", flag, flag === "--ledger" ? ledger : assets];
        const rows = [round("r", f.base, f.head), close("r")];
        assert.equal(await followRound(args, ctx, f.python(ledger, rows, 3)), 3);
        assert.equal(existsSync(join(cfg, "lineage.db")), false);
        assert.equal(readFileSync(daemon, "utf8"), "host\n");
        assert.deepEqual(f.log.calls, [["review-round", ...args]]);
        const reader = openSafeLineageReader(join(isolated, "lineage.db"));
        assert.equal(reader.kind, "ok");
        try {
          assert.deepEqual(
            listRecentPrLineage(reader.store, "r", 0).map((row) => [row.prRef, row.closedHeadSha]),
            [["v1", f.head]],
          );
        } finally {
          reader.store.close();
        }
        if (name === "state.db") assert.equal(f.log.stderr, "");
        else {
          assert.ok(f.log.stderr.startsWith("lineage: ignoring host AO_DAEMON_STATE_STORE"));
          assert.equal(f.log.stderr.trim().split("\n").length, 1);
        }
      },
    );
  }
}
void test(
  "F2: disabled lineage bypasses the Python bridge before taking the reviews lock",
  { timeout: PROCESS_HANG_TIMEOUT_MS },
  async () => {
    const f = fixture("l3-disabled");
    const ledger = join(f.home, "ledger.jsonl");
    for (const over of [
      { AO_LINEAGE: "off" },
      { AO_LINEAGE: "none" },
      { AO_LINEAGE: "0" },
      { AO_DAEMON_STATE_STORE: "off" },
      { AO_DAEMON_STATE_STORE: "none" },
    ]) {
      const result = await followRound(
        ["--ref", "v1", "--run-id", "r1"],
        f.ctx(over),
        f.python(ledger, [round("r", f.base, f.head)]),
      );
      assert.equal(result, undefined, JSON.stringify(over));
    }
    assert.deepEqual(f.log, { calls: [], stderr: "" });
    assert.equal(existsSync(ledger + ".reviews.lock.sqlite"), false);
    assert.equal(existsSync(ledger), false);
  },
);

void test(
  "F1: a relative store belongs to the invocation directory even with --repo-dir",
  { timeout: PROCESS_HANG_TIMEOUT_MS },
  async () => {
    const f = fixture("l3-relative");
    const ledger = join(f.home, "ledger.jsonl");
    const ctx = { ...f.ctx({ AO_DAEMON_STATE_STORE: "custom.db" }), cwd: f.home };
    const rows = [round("r", f.base, f.head), close("r")];
    assert.equal(
      await followRound(
        ["--ref", "v1", "--repo", "r", "--repo-dir", f.cwd],
        ctx,
        f.python(ledger, rows),
      ),
      0,
    );
    assert.equal(existsSync(join(f.cwd, "custom.db")), false);
    assert.equal(existsSync(join(f.home, "custom.db")), true);
  },
);
