// review-round end to end with the real lineage ports (cases.md LW1, LW2, LW4-LW6b, LW8): the
// command records the turn through the real recordReview on a temp ledger and the real cap step,
// then certifies a clean round into a temp v4 store under its own row's repo and ref, for every
// spelling Python's `_review_checkout_ref` records, the canonical URL's included (#1591). A follow-up
// PR's first round starts one deeper. Lineage prints nothing on stdout, and without a store it
// changes no row. Stand-ins: the reviewed range (X1 ports `reviewed_range` with --base), the
// closing (B6g2b), the cap and turn hooks, and the ports around the turn.
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { openStateStore, recordInferredLineage } from "../../state-store/entry.ts";
import {
  gitEnv,
  ISSUES,
  LABELS,
  LANDING,
  python as keysOf,
  repository,
  temp,
} from "../landing/forge/merged-lineage-harness.process.test.ts";
import type { Keys } from "../landing/forge/merged-lineage-harness.process.test.ts";
import {
  ledgerEntries,
  recordReview,
  reviewWriter,
  roundLineage,
  runReviewRound,
} from "./entry.ts";
import type { RecordPorts, Row, StartHook } from "./entry.ts";
import { capRecorder, recorder } from "./record-harness.process.test.ts";
import type { CapState } from "./record-harness.process.test.ts";
import { body, roundPorts } from "./round-harness.process.test.ts";
import type { State } from "./round-harness.process.test.ts";
import { python } from "./turn-harness.process.test.ts";

const paths = ["lib/b.ts", "src/a.ts"];
const OPTIONS: Row = {
  max_self_passes: 2,
  max_rounds: 3,
  on_cap: "stop",
  post_cap_fix_review: "never",
  stop_on_regression: false,
  after_cap_blocking: [],
};
const CAP: CapState = {
  rounds: [],
  decision: {},
  final: {},
  snapshots: [],
  policy: null,
  unresolved: false,
  coords: null,
  cycle: "replay refused",
  held: null,
  accept: {},
  rebase: "x",
  selected: true,
  authors: [],
  hygiene: false,
  round_policy: {},
  patch: null,
  diff: null,
  observed: { source: "checkout", supplied: null, target: null },
  compared: { kind: "patch-changed", error: null },
};
const NOTICE = "lineage: v1 r1 without cross-PR lineage";
const REPAIR =
  "the round stands and its blobs stay uncertified; check or rebuild the state store, and a later clean round certifies them";

/** The command's state: the checkout's repo and ref, and options the report reads. */
const stateOf = (repo: string, ref: string): State => ({
  warning: null,
  compat: null,
  assets: "",
  assets_error: false,
  target: null,
  repo,
  checkout_repo: repo,
  admission: null,
  project_error: null,
  options: { checkout: OPTIONS, target: OPTIONS, none: OPTIONS },
  checkout_ref: ref,
  rc: 0,
  turn: {
    n: 1,
    raise: null,
    message: "",
    mutate: {},
    extra: {},
    ci: [[], [], []],
    snapshot: null,
    total: 0,
    rung: null,
    written: true,
    fix_round: false,
    retries: [],
  },
});

/** recordReview's ports over the ledger and its writer; the cap step asks `lineageStart`. */
function recordPorts(path: string, base: string, lineageStart?: StartHook): RecordPorts {
  const observed = { source: "checkout", supplied: base, target: null };
  const cap = capRecorder({ ...CAP, observed }).hooks;
  const options = { env: { AO_HOST_ID: "host-1" }, skillVersion: "1.2.3", durable: false };
  const write = reviewWriter(path, new Map(), options);
  return {
    locks: { lock: (_lock, work) => work() },
    realpath: (file) => file,
    makedirs: () => undefined,
    refresh: () => undefined,
    checkoutIdentity: () => [],
    refRows: () => [],
    entries: () => ledgerEntries(path, { events: ["review-round", "self-review"], strict: true }),
    shadowMatch: (_row, admitted) => admitted,
    turn: recorder({ checkout: null, context: {}, implementers: [], coverage: true }).hooks,
    cap: lineageStart === undefined ? cap : { ...cap, lineageStart },
    tail: {
      adjudications: () => [],
      evidence: () => undefined,
      manifest: () => ({}),
      ci: () => ({ failed: [], fixes: [] }),
    },
    redesignRounds: () => [],
    decorate: (row) => row,
    admit: () => undefined,
    write,
  };
}

const certified = (stateDb: string): string[][] => {
  const store = openStateStore(stateDb, { nowMs: 1 });
  try {
    const sql = "SELECT repo, pr_ref, path, verified_head_sha AS v FROM certified_blobs";
    const rows = store.db.prepare(`${sql} ORDER BY pr_ref, path`).all();
    return rows.map((row) => [row.repo, row.pr_ref, row.path, row.v].map(String));
  } finally {
    store.close();
  }
};
/** The ledger's rows without the random `idempotency_key` each write draws. */
const ledgerRows = (path: string): Row[] =>
  readFileSync(path, "utf8")
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => {
      const { idempotency_key: _key, ...row } = JSON.parse(line) as Row;
      return row;
    });

type Range = { readonly cwd: string; readonly base: string; readonly head: string };
type Run = {
  readonly rc: number;
  readonly out: readonly string[];
  readonly warned: readonly string[];
  readonly events: readonly string[];
  /** How many rounds came before each recorded turn. */
  readonly earlier: readonly number[];
  readonly ledger: readonly Row[];
};

/**
 * One review-round over `range`: with `env` the real lineage ports run, else none does. `probe` is
 * the v4 store whose certified rows `events` counts at the append and at the report.
 */
function run(
  a: Row,
  state: State,
  range: Range,
  env?: Readonly<Record<string, string>>,
  probe: string | null = env?.AO_DAEMON_STATE_STORE ?? null,
): Run {
  const [out, warned, events]: [string[], string[], string[]] = [[], [], []];
  const earlier: number[] = [];
  const ports = roundPorts(a, state, temp, out, []);
  const { base, head } = range;
  const count = () => (probe === null ? "-" : String(certified(probe).length));
  const record: typeof ports.record = (input, context) => {
    const turn = recordReview(
      {
        ...input,
        record: { ...input.record, base, head, dirty: false },
        coordinates: { base, head },
      },
      recordPorts(input.path, base, context.lineageStart),
    );
    events.push(`appended ${count()}`);
    if (turn.kind === "recorded") earlier.push(turn.earlier.length);
    return turn;
  };
  const finish: typeof ports.finish = (...args) => (
    events.push(`finish ${count()}`),
    ports.finish(...args)
  );
  const warn = (line: string) => warned.push(line);
  const lineage =
    env === undefined ? {} : { lineage: roundLineage({ ...gitEnv, ...env }, () => 2, warn) };
  const rc = runReviewRound(a, { ...ports, record, finish, ...lineage });
  return { rc, out, warned, events, earlier, ledger: ledgerRows(String(a.ledger)) };
}

let made = 0;
/** The namespaces Python's argparse builds for review-round argvs, each with its own ledger. */
function namespaces(cwd: string, rounds: readonly (readonly string[])[]): Row[] {
  const argvs = rounds.map((argv) => [
    "review-round",
    ...argv,
    "--repo-dir",
    cwd,
    "--ledger",
    join(temp, `e2e-${made++}.jsonl`),
  ]);
  const answers = python(
    body,
    argvs.map((argv) => ["parse", argv] as const),
  );
  return answers.map((answer, index) => {
    const ns = (answer as unknown[])[1] as Row | null;
    assert.ok(ns !== null, JSON.stringify(argvs[index]));
    writeFileSync(String(ns.ledger), "");
    return ns;
  });
}
const v4 = (name: string): string => {
  const path = join(temp, name);
  openStateStore(path, { nowMs: 1 }).close();
  return path;
};

function pr(name: string) {
  const checkout = repository(name);
  checkout.write("README.md", "# r\n");
  const base = checkout.commit("base");
  checkout.write("src/a.ts", "export const a = 1;\n");
  checkout.write("lib/b.ts", "export const b = 1;\n");
  checkout.write("docs/x.md", "notes\n");
  const head = checkout.commit("PR 12");
  const keys = keysOf<Keys>({
    op: "keys",
    cwd: checkout.cwd,
    landing: LANDING,
    issues: ISSUES,
    labels: LABELS,
    base,
    head,
  });
  return { ...checkout, base, head, keys };
}
const clean = (label: string) => ["--ref", label, "--run-id", "r1", "--result", "clean"];

void test("a clean first round certifies its production blobs under its own row's keys, after the append (LW4, LW8)", () => {
  const { cwd, base, head, keys } = pr("e2e-keys");
  const range = { cwd, base, head };
  const all = namespaces(
    cwd,
    LABELS.flatMap((label) => [clean(label), clean(label)]),
  );
  for (const [index, [ref]] of keys.rows.entries()) {
    const label = LABELS[index] ?? "";
    const [withLineage, plain] = [all[2 * index], all[2 * index + 1]] as [Row, Row];
    const stateDb = v4(`e2e-keys-${index}.sqlite`);
    const state = stateOf(keys.repo, ref);
    const got = run(withLineage, state, range, { AO_DAEMON_STATE_STORE: stateDb });
    const without = run(plain, state, range);
    assert.deepEqual([got.rc, got.warned, got.events], [0, [], ["appended 0", "finish 2"]], label);
    // Lineage prints nothing on stdout, and a root PR's row is the row without it.
    assert.deepEqual(got.out, without.out, label);
    assert.deepEqual(got.ledger, without.ledger, label);
    assert.deepEqual([got.ledger[0]?.repo, got.ledger[0]?.ref], [keys.repo, ref], label);
    assert.deepEqual(
      certified(stateDb),
      paths.map((path) => [keys.repo, ref, path, `${head}?`]),
      label,
    );
  }
  // The canonical URL is recorded as Python's checkout ref spells it, never normalized.
  assert.equal(keys.rows[2]?.[0], "https:-github.com-o-r-pull-12");
});

void test("a follow-up PR's first round starts one deeper than the PR its parent closed as (LW1, LW8)", () => {
  const { cwd, base, head, keys, write, commit } = pr("e2e-follow-up");
  const stateDb = v4("e2e-follow-up.sqlite");
  const env = { AO_DAEMON_STATE_STORE: stateDb };
  const [refA = "", refB = ""] = [keys.rows[2]?.[0], keys.rows[7]?.[0]];
  const [a, b] = namespaces(cwd, [clean(LABELS[2] ?? ""), clean(LABELS[7] ?? "")]) as [Row, Row];
  assert.equal(run(a, stateOf(keys.repo, refA), { cwd, base, head }, env).rc, 0);
  // A's closing (B6g2b stands in) seals A's blobs under the keys A's round recorded.
  const store = openStateStore(stateDb, { nowMs: 3 });
  const closing = {
    repo: keys.repo,
    prRef: refA,
    prodFiles: paths,
    prodLoc: 2,
    linkedIssues: ISSUES,
  };
  recordInferredLineage(store, { ...closing, closedHeadSha: head, nowMs: 3 });
  store.close();
  write("lib/b.ts", "export const b = 2;\n");
  const headB = commit("PR 13");
  const got = run(b, stateOf(keys.repo, refB), { cwd, base, head: headB }, env);
  assert.deepEqual([got.rc, got.warned], [0, []]);
  assert.equal(got.ledger[0]?.lineage_depth, 1);
  assert.deepEqual(
    certified(stateDb).filter(([, prRef]) => prRef === refB),
    paths.map((path) => [keys.repo, refB, path, `${headB}?`]),
  );
});

void test("lineage off or a broken store keeps the row and says why once; findings certify nothing (LW2, LW5, LW6b)", () => {
  const { cwd, base, head, keys } = pr("e2e-off");
  const range = { cwd, base, head };
  const ref = keys.rows[3]?.[0] ?? "";
  const findings = [
    "--ref",
    "12",
    "--run-id",
    "r1",
    "--result",
    "findings",
    "--finding-class",
    "security=1",
  ];
  const [plain, none, off, broken, found] = namespaces(cwd, [
    clean("12"),
    clean("12"),
    clean("12"),
    clean("12"),
    findings,
  ]) as [Row, Row, Row, Row, Row];
  const state = stateOf(keys.repo, ref);
  const without = run(plain, state, range);
  const missing = run(none, state, range, {});
  assert.deepEqual(missing.warned, [`${NOTICE} (no state store is configured)`]);
  assert.deepEqual([missing.ledger, missing.out], [without.ledger, without.out]);
  const stateDb = v4("e2e-off.sqlite");
  const disabled = run(off, state, range, { AO_DAEMON_STATE_STORE: stateDb, AO_NO_DAEMON: "1" });
  assert.deepEqual(disabled.warned, [`${NOTICE} (AO_NO_DAEMON=1 turns lineage off)`]);
  assert.deepEqual(certified(stateDb), []);
  const file = join(temp, "e2e-broken.sqlite");
  writeFileSync(file, "not a database\n");
  const bytes = readFileSync(file);
  const bad = run(broken, state, range, { AO_DAEMON_STATE_STORE: file }, null);
  assert.deepEqual(bad.warned, [
    `${NOTICE} (the state store cannot be opened)`,
    `certified blobs not recorded (the state store cannot be opened); ${REPAIR}`,
  ]);
  assert.deepEqual([bad.ledger, bad.out], [without.ledger, without.out]);
  assert.deepEqual(readFileSync(file), bytes);
  const blocked = run(found, state, range, { AO_DAEMON_STATE_STORE: stateDb });
  assert.deepEqual([blocked.rc, blocked.warned], [0, []]);
  assert.deepEqual(certified(stateDb), []);
});

void test("a clean second round certifies with the first round among the rows before it (LW4)", () => {
  const { cwd, base, head, keys } = pr("e2e-second");
  const stateDb = v4("e2e-second.sqlite");
  const env = { AO_DAEMON_STATE_STORE: stateDb };
  const ref = keys.rows[5]?.[0] ?? "";
  const findings = [
    "--ref",
    "PR-12",
    "--run-id",
    "r1",
    "--result",
    "findings",
    "--finding-class",
    "security=1",
  ];
  const second = ["--ref", "PR-12", "--run-id", "r2", "--result", "clean"];
  const [one, parsed] = namespaces(cwd, [findings, second]) as [Row, Row];
  const two = { ...parsed, ledger: one.ledger };
  const range = { cwd, base, head };
  const state = stateOf(keys.repo, ref);
  const first = run(one, state, range, env);
  assert.deepEqual([first.rc, first.earlier, certified(stateDb)], [0, [0], []]);
  const got = run(two, state, range, env);
  assert.deepEqual([got.rc, got.warned, got.earlier], [0, [], [1]]);
  assert.deepEqual(
    got.ledger.map((row) => row.run_id),
    ["r1", "r2"],
  );
  assert.deepEqual(
    certified(stateDb),
    paths.map((path) => [keys.repo, ref, path, `${head}?`]),
  );
});
