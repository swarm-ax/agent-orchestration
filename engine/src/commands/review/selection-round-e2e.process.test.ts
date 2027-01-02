// review-round with `--selection` end to end (A2b, Part of #617). A TypeScript round loads the
// receipt's binding and records the bound worker run and reviewer through the real recordReview.
// Its certification judges that identity with the independence reader (D4 of A1b), as the bridge
// judges the round Python's own CLI records from the same receipt in the same checkout. Both
// rows carry the same identity. An eligible reviewer's clean round certifies on both sides, and so
// does a same-family pair recorded with its relation, which land-check counts; an author's bound run
// certifies nothing on either, and both refuse a reviewer whose model aliases the implementer's
// unless the local catalog beside --assets drops the alias.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { gitEnv, temp } from "../landing/forge/merged-lineage-harness.process.test.ts";
import { afterPython, beforePython } from "./after-python.ts";
import { independenceReader, roundLineage } from "./entry.ts";
import type { Row, SelectionPorts } from "./entry.ts";
import {
  certified,
  namespaces,
  paths,
  pr,
  rangeEnv,
  ranged,
  run,
  stateOf,
  v4,
} from "./round-e2e-harness.process.test.ts";
import { BOUND, ledger, RECEIPT, SEL } from "./selection-harness.process.test.ts";

const orch = new URL("../../../../skills/agent-orchestration/scripts/orch.py", import.meta.url)
  .pathname;
/** The round harness's clock, which both sides read the receipt at. */
const NOW = "2026-12-22T09:30:15+00:00";
const OPTIONS = { max_rounds: 3, stop_on_regression: false, after_cap_blocking: [] };
const catalog = (name: string, ...lines: string[]): string => {
  const path = join(temp, name);
  writeFileSync(path, ["models:", ...lines, ""].join("\n"));
  return path;
};
const IMPL = "  - {id: impl-x, family: f1}";
const CROSS = catalog("a2b-cross.yaml", IMPL, "  - {id: rev-y, family: f2}");
const ONE = catalog("a2b-one-family.yaml", IMPL, "  - {id: rev-y, family: f1}");
// The reviewer's model is also an alias of the implementer's, so land-check would not count it.
const ALIAS = catalog("a2b-alias.yaml", IMPL, "  - {id: rev-y, family: f2, aliases: [impl-x]}");
/** Assets whose local catalog drops the alias, so the round judges with it or disqualifies. */
function localAssets(): string {
  const dir = join(temp, "a2b-local");
  mkdirSync(dir);
  writeFileSync(join(dir, "catalog.local.yaml"), "models:\n  - {id: rev-y, family: f2}\n");
  writeFileSync(join(dir, "assets.yaml"), "{}\n");
  return join(dir, "assets.yaml");
}
const RUNG = "openai:rev-y@high";
const SELECTED: readonly Row[] = [
  {
    ...RECEIPT,
    ts: "2026-12-22T09:00:00+00:00",
    rung: RUNG,
    candidates: [RUNG],
    score_breakdown: { [RUNG]: { capability: 3 } },
  },
  { ...BOUND, rung: RUNG, ts: "2026-12-22T09:10:00+00:00" },
];
// The bound worker run is the implementer's own: land-check never counts it as a review.
const AUTHOR = { event: "complete", role: "implementer", run_id: "w-1", repo: "r", ref: "v1" };
const IDENTITY = ["run_id", "provider", "model", "effort", "implementer", "family", "relation"];

/** The last row of a ledger, cut to its identity and range. */
function identity(path: string): unknown[] {
  const rows = readFileSync(path, "utf8").trim().split("\n");
  const row = JSON.parse(rows.at(-1) ?? "{}") as Row;
  return [...IDENTITY, "result", "base", "head"].map((key) => row[key]);
}

/** The selection reads over the round's ledger, at the harness's clock. */
const selection = (a: Row): SelectionPorts => ({
  ap: "/assets.yaml",
  ledger: String(a.ledger),
  assets: () => new Map(),
  now: () => Date.parse(NOW) * 1000,
  identity: () => false,
  matchesRepo: (bound, receipt) => bound === "r" && receipt === "r",
});

/** The same receipt read by a TypeScript round and by Python's CLI with the bridge: what each
 *  certified as [path, verified head], and each row's identity. */
function bothSides(
  name: string,
  judge: string,
  rows: readonly Row[],
  { rc = 0, assets }: { readonly rc?: number; readonly assets?: string } = {},
) {
  const { cwd, base, head } = pr(name);
  const argv = ["--ref", "v1", "--selection", SEL, "--implementer", "impl-x", "--result", "clean"];
  const local = assets === undefined ? [] : ["--assets", assets];
  const flags = [...argv, ...ranged(base, head), "--catalog", judge, ...local];
  const [ns] = namespaces(cwd, [flags]) as [Row];
  writeFileSync(String(ns.ledger), ledger(...rows));
  const ts = v4(`${name}-ts.sqlite`);
  const env = { AO_DAEMON_STATE_STORE: ts };
  const got = run(
    ns,
    stateOf("r", "v1"),
    { cwd, base, head },
    env,
    ts,
    undefined,
    [],
    undefined,
    [],
    {
      selection,
    },
  );
  assert.equal(got.rc, rc, got.out.join("\n"));
  // Python's CLI records the same round from the same receipt; the bridge then judges its row.
  const py = join(temp, `${name}-py.jsonl`);
  writeFileSync(py, ledger(...rows));
  const home = join(temp, `${name}-home`);
  mkdirSync(home);
  const state = { HOME: home, XDG_STATE_HOME: join(home, "state"), AO_NO_DAEMON: "1" };
  const mark = beforePython(py);
  const all = [
    "-B",
    orch,
    "review-round",
    ...flags,
    "--repo-dir",
    cwd,
    "--ledger",
    py,
    "--now",
    NOW,
  ];
  const done = spawnSync("python3", all, {
    encoding: "utf8",
    env: { ...rangeEnv(state), _AO_HANDED_OFF: "1" },
  });
  assert.equal(done.status, rc, `${done.stdout}${done.stderr}`);
  const db = v4(`${name}-py.sqlite`);
  const warned: string[] = [];
  const lineage = roundLineage(
    { ...gitEnv, AO_DAEMON_STATE_STORE: db },
    () => 2,
    (line) => {
      warned.push(line);
    },
  )(cwd);
  const ap = assets ?? join(home, "a");
  const independence = independenceReader({ ledger: py, catalog: judge, assets: ap });
  const certify = { ...lineage.certify, independence };
  const ports = { options: () => OPTIONS, lineage: { ...lineage, certify } };
  afterPython(py, mark, { repo: "r", ref: "v1", runId: "w-1" }, ports);
  const blobs = (store: string) => certified(store).map(([, , path, at]) => [path, at]);
  return {
    certified: [blobs(ts), blobs(db)],
    rows: [identity(String(ns.ledger)), identity(py)],
    warned: [got.warned, warned],
    out: [got.out.join(""), `${done.stdout}${done.stderr}`],
    head,
  };
}

void test("a --selection round certifies only when land-check would count its bound reviewer, as the bridge judges Python's round (A2b D4)", () => {
  const eligible = bothSides("a2b-cross", CROSS, SELECTED);
  const [ts, py] = eligible.rows;
  assert.deepEqual(ts, py);
  assert.deepEqual(ts?.slice(0, 7), [
    "w-1",
    "openai",
    "rev-y",
    "high",
    "impl-x",
    "f2",
    "cross-family",
  ]);
  const blobs = (head: string) => paths.map((path) => [path, `${head}?`]);
  assert.deepEqual(eligible.certified, [blobs(eligible.head), blobs(eligible.head)]);
  assert.deepEqual(eligible.warned, [[], []]);
  // The implementer's own run, bound by the receipt, certifies nothing on either side.
  const author = bothSides("a2b-author", CROSS, [AUTHOR, ...SELECTED]);
  assert.deepEqual(author.rows[0], author.rows[1]);
  assert.deepEqual(author.certified, [[], []]);
  // A same-family pair is recorded with its relation, which land-check counts.
  const family = bothSides("a2b-one-family", ONE, SELECTED);
  assert.deepEqual(family.rows[0], family.rows[1]);
  assert.equal(family.rows[0]?.[6], "same-family");
  assert.deepEqual(family.certified, [blobs(family.head), blobs(family.head)]);
  // A disqualified reviewer, an alias of the implementer's model: both refuse it and record nothing.
  const alias = bothSides("a2b-alias", ALIAS, SELECTED, { rc: 1 });
  // Each ledger still ends with the receipt's binding.
  assert.deepEqual(alias.rows[0], alias.rows[1]);
  assert.deepEqual(alias.rows[0]?.slice(0, 2), ["sel-1", undefined]);
  const refusal =
    "action: --reviewer 'openai:rev-y@high' aliases the implementer model; run orch.py";
  assert.deepEqual(
    alias.out.map((text) => text.includes(refusal)),
    [true, true],
  );
  assert.deepEqual(alias.certified, [[], []]);
  // The local catalog beside --assets drops the alias: both record the pair and certify it.
  const local = bothSides("a2b-local", ALIAS, SELECTED, { assets: localAssets() });
  assert.deepEqual(local.rows[0], local.rows[1]);
  assert.equal(local.rows[0]?.[6], "cross-family");
  assert.deepEqual(local.certified, [blobs(local.head), blobs(local.head)]);
});

void test("a --selection round over adjudicated rounds or a ledger the read defers on defers before the reviews lock exists (a2b-r1 F1)", () => {
  const { cwd, base, head } = pr("a2b-adjudicated");
  const argv = ["--ref", "v1", "--selection", SEL, "--implementer", "impl-x", "--result", "clean"];
  const flags = [...argv, ...ranged(base, head), "--catalog", CROSS];
  const [adjudicatedRound, repeatedKey] = namespaces(cwd, [flags, flags]) as [Row, Row];
  const adjudicated = {
    event: "review-round",
    ts: "2026-12-22T08:00:00+00:00",
    repo: "r",
    ref: "v1",
    run_id: "r0",
    result: "findings",
    base,
    head,
    dirty: false,
    adjudication_ids: ["adj-1"],
  };
  const range = { cwd, base, head };
  // A review row that repeats a key: the round's read defers on it, the receipt's skips it.
  const repeated = JSON.stringify({ ...adjudicated, adjudication_ids: [] }).replace(
    '"result":"findings"',
    '"result":"findings","result":"findings"',
  );
  for (const [ns, rows, message] of [
    [
      adjudicatedRound,
      [adjudicated, ...SELECTED],
      "adjudicated rounds need the adjudication history",
    ],
    [repeatedKey, [repeated, ...SELECTED], "a review row repeats a key"],
  ] as const) {
    const path = String(ns.ledger);
    writeFileSync(path, ledger(...rows));
    const before = readFileSync(path);
    const deferred = () =>
      run(ns, stateOf("r", "v1"), range, undefined, null, undefined, [], undefined, [], {
        selection,
      });
    // The defer's own reason, so no other error passes.
    assert.throws(deferred, { message }, path);
    // Python reruns the whole command: nothing of the round's may exist before it does.
    assert.equal(existsSync(`${path}.reviews.lock.sqlite`), false, path);
    assert.deepEqual(readFileSync(path), before);
  }
});

void test("a --selection round on a host without its identity defers before the reviews lock exists, and one over a ledger due to rotate rotates it and records (a2b-r2 F2)", () => {
  const { cwd, base, head } = pr("a2b-writer");
  const argv = ["--ref", "v1", "--selection", SEL, "--implementer", "impl-x", "--result", "clean"];
  const flags = [...argv, ...ranged(base, head), "--catalog", CROSS];
  const [hostless, rotating] = namespaces(cwd, [flags, flags]) as [Row, Row];
  // A host whose identity Python has not created yet: no AO_HOST_ID and no host-id file.
  const home = join(temp, "a2b-writer-home");
  mkdirSync(home);
  const range = { cwd, base, head };
  const round = (ns: Row, host?: Readonly<Record<string, string>>) =>
    run(ns, stateOf("r", "v1"), range, undefined, null, undefined, [], host, [], { selection });
  const path = String(hostless.ledger);
  writeFileSync(path, ledger(...SELECTED));
  const hostlessGot = round(hostless, { HOME: home });
  assert.equal(hostlessGot.rc, 0);
  const createdHost = readFileSync(
    join(home, ".local/state/agent-orchestration/host-id"),
    "utf8",
  ).trim();
  assert.equal(createdHost.length, 32);
  assert.equal(
    createdHost.split("").every((ch) => "0123456789abcdef".includes(ch)),
    true,
  );
  const entry = hostlessGot.ledger.at(-1);
  assert.ok(entry !== undefined);
  assert.equal(entry.event, "review-round");
  assert.equal(entry.host_id, createdHost);
  // Rows of an event no read takes, past the 2 MiB where Python rotates the active ledger first:
  // the writer rotates it as Python's append does, then appends the round's row.
  const pad = { event: "note", ts: "2026-12-22T08:00:00+00:00", text: "x".repeat(1024) };
  const full = Array.from({ length: 2100 }, () => pad);
  const busy = String(rotating.ledger);
  writeFileSync(busy, ledger(...full, ...SELECTED));
  const filled = readFileSync(busy);
  const got = round(rotating);
  assert.equal(got.rc, 0);
  assert.deepEqual(readFileSync(`${busy}.archive-${"1".padStart(16, "0")}`), filled);
  assert.deepEqual(
    got.ledger.map((row) => row.event),
    ["review-round"],
  );
});
