// Shared setup for review-round end to end (cases.md LW1, LW2, LW4-LW6b, LW8, B4g): Python's
// argparse builds each argv's namespace, and the command runs it with the real reviewed range over
// the checkout's git (`checkoutRange`), the real recordReview on a temp ledger with the SQLite reviews
// lock Python shares, the real cap step and, given an environment, the real lineage ports over a temp
// v4 store. Stand-ins: the closing (B6g2b), the cap and turn hooks, and the ports around the turn.
// `pythonRange` runs Python's reviewed_range in a given environment, to compare `checkoutRange`.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { openStateStore } from "../../state-store/entry.ts";
import {
  gitEnv,
  ISSUES,
  LABELS,
  LANDING,
  python as keysOf,
  repository,
  temp,
} from "../landing/forge/merged-lineage-harness.process.test.ts";
import type { Checkout, Keys } from "../landing/forge/merged-lineage-harness.process.test.ts";
import {
  checkoutRange,
  ledgerEntries,
  recordReview,
  reviewWriter,
  roundLineage,
  runReviewRound,
} from "./entry.ts";
import type { RecordPorts, RoundPorts, Row, StartHook, StorageAssets, TailHooks } from "./entry.ts";
import { capRecorder, recorder } from "./record-harness.process.test.ts";
import type { CapState } from "./record-harness.process.test.ts";
import { body, roundPorts } from "./round-harness.process.test.ts";
import type { State } from "./round-harness.process.test.ts";
import { python } from "./turn-harness.process.test.ts";

export const paths = ["lib/b.ts", "src/a.ts"];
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
export const NOTICE = "lineage: v1 r1 without cross-PR lineage";
export const REPAIR =
  "the round stands and its blobs stay uncertified; check or rebuild the state store, and a later clean round certifies them";

/** The command's state: the checkout's repo and ref, and options the report reads. */
export const stateOf = (repo: string, ref: string): State => ({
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

/** The writer's environment unless a test gives one: a host whose identity Python already made. */
const HOST: Readonly<Record<string, string>> = { AO_HOST_ID: "host-1" };

/**
 * recordReview's ports over the ledger and its writer, whose environment is `env`; the cap step asks
 * `lineageStart`. Without `locks`, the reviews lock is the production one.
 */
function recordPorts(
  path: string,
  base: string,
  lineageStart?: StartHook,
  locks?: RecordPorts["locks"],
  env = HOST,
  rounds: readonly Row[] = [],
  evidence: TailHooks["evidence"] = () => undefined,
  assets: StorageAssets = { map: new Map(), text: "" },
): RecordPorts {
  const observed = { source: "checkout", supplied: base, target: null };
  const cap = capRecorder({ ...CAP, observed, rounds: [...rounds] }).hooks;
  const options = { env, skillVersion: "1.2.3", durable: false };
  const write = reviewWriter(path, assets, options);
  return {
    ...(locks === undefined ? {} : { locks }),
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
      evidence,
      manifest: () => ({}),
      ci: () => ({ failed: [], fixes: [] }),
    },
    redesignRounds: () => [],
    decorate: (row) => row,
    admit: () => undefined,
    write,
  };
}

export const certified = (stateDb: string): string[][] => {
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
export const ledgerRows = (path: string): Row[] =>
  readFileSync(path, "utf8")
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => {
      const { idempotency_key: _key, ...row } = JSON.parse(line) as Row;
      return row;
    });

/** The PR's checkout and the base its cap step observes; the argv says whether a round has a range.
 *  `rounds` are the earlier rounds the cap step's history reads (none by default), and `evidence`
 *  is the turn's evidence check (none holds by default). */
export type Range = {
  readonly cwd: string;
  readonly base: string;
  readonly head: string;
  readonly rounds?: readonly Row[];
  readonly evidence?: TailHooks["evidence"];
};
export type Run = {
  readonly rc: number;
  readonly out: readonly string[];
  readonly warned: readonly string[];
  readonly events: readonly string[];
  /** How many rounds came before each recorded turn. */
  readonly earlier: readonly number[];
  readonly ledger: readonly Row[];
};

/**
 * One review-round in `range`'s checkout: with `env` the real lineage ports run, else none does.
 * `probe` is the v4 store whose certified rows `events` counts at the append and at the report.
 * `out` and `warned` take the printed lines and the lineage warnings, so a test can read what a round
 * that throws printed. `host` is the writer's environment, `selection` reads `--selection`'s
 * receipt (A2b), and `assets` are the writer's assets (none by default).
 */
export function run(
  a: Row,
  state: State,
  range: Range,
  env?: Readonly<Record<string, string>>,
  probe: string | null = env?.AO_DAEMON_STATE_STORE ?? null,
  locks?: RecordPorts["locks"],
  out: string[] = [],
  host = HOST,
  warned: string[] = [],
  selection: Pick<RoundPorts<unknown>, "selection"> = {},
  assets?: StorageAssets,
): Run {
  const events: string[] = [];
  const earlier: number[] = [];
  const ports = roundPorts(a, state, temp, out, []);
  const count = () => (probe === null ? "-" : String(certified(probe).length));
  const record: typeof ports.record = (input, context) => {
    const turn = recordReview(
      input,
      recordPorts(
        input.path,
        range.base,
        context.lineageStart,
        locks,
        host,
        range.rounds,
        range.evidence,
        assets,
      ),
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
  const rc = runReviewRound(a, {
    ...ports,
    range: checkoutRange(gitEnv),
    record,
    finish,
    ...lineage,
    ...selection,
  });
  return { rc, out, warned, events, earlier, ledger: ledgerRows(String(a.ledger)) };
}

let made = 0;
/** The namespaces Python's argparse builds for review-round argvs, each with its own ledger. */
export function namespaces(cwd: string, rounds: readonly (readonly string[])[]): Row[] {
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
const scripts = new URL("../../../../skills/agent-orchestration/scripts/", import.meta.url)
  .pathname;
// Python's reviewed_range for a parsed namespace, with the target tip when one is given; its git
// inherits this process's environment. The answer ends with what it printed.
const PYTHON_RANGE = `import contextlib, io, json, sys, types
sys.path.insert(0, ${JSON.stringify(scripts)})
import orch
core = orch._review_outcome.args[0]
a = types.SimpleNamespace(**json.loads(sys.argv[2]))
if len(sys.argv) > 3:
    a._review_target = types.SimpleNamespace(tip=sys.argv[3])
out = io.StringIO()
try:
    with contextlib.redirect_stdout(out):
        got = core._sibling_module("orch_review_inputs").reviewed_range(core, a, sys.argv[1], "clean", {})
    print(json.dumps(["ok", got, out.getvalue()]))
except ValueError as exc:
    print(json.dumps(["raises", str(exc), out.getvalue()]))`;

/** The tests' git environment with `extra` over it. */
export const rangeEnv = (extra: Readonly<Record<string, string>> = {}): Record<string, string> => ({
  ...gitEnv,
  ...extra,
});

/** git in `cwd` with the tests' environment and identity; its trimmed stdout. */
export function gitIn(cwd: string, ...args: string[]): string {
  const config = ["user.name=T", "user.email=t@example.invalid", "commit.gpgSign=false"];
  const result = spawnSync("git", [...config.flatMap((pair) => ["-c", pair]), ...args], {
    cwd,
    env: gitEnv,
    encoding: "utf8",
  });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
}

/**
 * Python's reviewed range of `a` in `cwd`, with `extra` over the tests' git environment and the
 * target `tip` when given, and that environment for TypeScript's `checkoutRange`.
 */
export function pythonRange(
  cwd: string,
  a: Row,
  extra: Readonly<Record<string, string>>,
  tip?: string,
): { readonly env: Record<string, string>; readonly answer: unknown } {
  const env = rangeEnv(extra);
  const args = [
    "-B",
    "-c",
    PYTHON_RANGE,
    cwd,
    JSON.stringify(a),
    ...(tip === undefined ? [] : [tip]),
  ];
  const py = spawnSync("python3", args, { encoding: "utf8", env: { ...env, AO_NO_DAEMON: "1" } });
  assert.equal(py.status, 0, py.stderr);
  return { env, answer: JSON.parse(py.stdout.trim().split("\n").at(-1) ?? "null") as unknown };
}
export const v4 = (name: string): string => {
  const path = join(temp, name);
  openStateStore(path, { nowMs: 1 }).close();
  chmodSync(path, 0o600);
  return path;
};

/** A PR's checkout: a base commit, then a head that changes two production files and a doc. */
export function pr(name: string): Checkout & { base: string; head: string; keys: Keys } {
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
export const clean = (label: string, ...range: string[]): string[] => [
  "--ref",
  label,
  "--run-id",
  "r1",
  "--result",
  "clean",
  ...range,
];
/** The flags of a round reviewed against `--base`, with the evidence Python asks for. */
export const ranged = (base: string, head: string): string[] => [
  "--base",
  base,
  "--head",
  head,
  "--evidence",
  "e2e-report",
];
