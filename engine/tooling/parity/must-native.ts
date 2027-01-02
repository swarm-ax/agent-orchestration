// Run host-shape/must-answer.json through a native binary on the host that
// must-answer.process.test.ts builds. The binary runs as the skill launcher runs it: `AO_PYTHON_CLI`
// names a copy of the skill whose orch.py only exits 97, so exit 97 means the row fell to Python.
// A retired row runs first and must reach that stub. A handled row that falls, crashes, exits with a
// code its kind does not allow, or refuses with other lines fails the step. host-shape/native-gaps.json
// excuses only a listed row that still falls to Python, and a listed row that answers must leave it.
//
// A row the binary answers also runs on Node (src/cli.ts) on its own fresh copy of the host with the
// same clock, and the two must agree on exit code, stdout, stderr and written files: the optimizer
// can miscompile arithmetic into a wrong number with exit 0 (vercel-labs/scriptc#5798). This
// native-vs-Node comparison is provisional: its permanent home is
// https://github.com/swarm-ax/swarmready/issues/775.
//
// Rows marked launcher use the installed skill's default route. Deliberate deferrals must
// reach the stub silently and leave the host unchanged. Full mode runs every covered row.
// Musl smoke runs one covered row per command, preferring a successful handled row.
// Both modes run the retired probe, both installed entry points for every released command,
// and the uncached ledger cases. The binary cannot see the build checkout by default.
//
// `--keyed-shared` is for the Node bundle only: it answers keyed calls itself, so instead of
// requiring them to fall to Python, the step proves it shares Python's receipt lock and store.
//
//   node tooling/parity/must-native.ts <binary> [--no-hide-source] [--keyed-shared] [--musl-smoke | --row '<args as JSON>']
import { accessSync, constants, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

import {
  newHostId,
  refusal,
  type Outcome,
  type Run,
} from "../../src/slice-router/host-shape/tree.ts";
import {
  differs,
  hideSource,
  installCandidate,
  prepareHost,
  pythonAt,
  pythonOracle,
  readReleased,
  releasedEnv,
  setUp,
  stageBinary,
  unwrapped,
  type Done,
  type Engine,
  type Host,
  type Wrap,
} from "./must-native-host.ts";
import { keyedSharesPython, keyedStaysPython } from "./must-native-keyed.ts";
import { uncachedLedger } from "./must-native-ledger.ts";
import { isWriteGuardOutput } from "./write-guard.ts";

export type Row = {
  args: string[];
  expect: string;
  exitCode?: number;
  stage?: number;
  launcher?: true | "handled" | "fallback";
  freshHost?: true;
};
export type Gap = { args: string[]; reason: string; owner: string };
type Ran = Outcome & { row: Row; failure: string | undefined; run: Run };

const shape = fileURLToPath(new URL("../../src/slice-router/host-shape/", import.meta.url));
const NODE: Engine = {
  file: process.execPath,
  lead: [fileURLToPath(new URL("../../src/cli.ts", import.meta.url))],
};
const GAPS = "src/slice-router/host-shape/native-gaps.json";
const key = (args: readonly string[]): string => JSON.stringify(args);

export function readRows(): Row[] {
  return JSON.parse(readFileSync(join(shape, "must-answer.json"), "utf8")) as Row[];
}

export function readGaps(): Gap[] {
  return JSON.parse(readFileSync(join(shape, "native-gaps.json"), "utf8")) as Gap[];
}

const LAUNCHER_EXPECT = { handled: "handled", fallback: "deferred: launcher" } as const;
const expected = (row: Row): string =>
  typeof row.launcher === "string" ? LAUNCHER_EXPECT[row.launcher] : row.expect;
const expectsFallback = (row: Row): boolean => expected(row).startsWith("deferred: ");
const covered = (row: Row): boolean =>
  expected(row).startsWith("handled") || row.launcher !== undefined;

function coveredRows(rows: readonly Row[], muslSmoke: boolean): Row[] {
  const all = rows.filter(covered);
  if (!muslSmoke) return all;
  const selected = new Map<string, Row>();
  for (const row of all) {
    const command = row.args[0];
    if (command === undefined) continue;
    const prior = selected.get(command);
    if (prior === undefined || (prior.expect !== "handled" && row.expect === "handled"))
      selected.set(command, row);
  }
  return [...selected.values()];
}

function listedGaps(gaps: readonly Gap[], handled: readonly Row[], muslSmoke: boolean) {
  const keys = new Set(handled.map((row) => key(row.args)));
  const listed = muslSmoke ? gaps.filter((gap) => keys.has(key(gap.args))) : gaps;
  return new Map(listed.map((gap) => [key(gap.args), gap]));
}

function allowedExits(row: Row): number[] {
  if (expected(row) === "handled" && row.exitCode !== undefined) return [row.exitCode];
  if (expected(row) === "handled: refusal") return [1, 2];
  if (row.args[0] === "defer") return [0, 5];
  if (row.args[0] === "retro-check" && row.args.includes("--landing-lane")) return [0, 3];
  if (row.args[0] === "prod-check" && row.args.includes("--ledger")) return [2];
  if (row.args[0] === "prod-check" && row.args.includes("--landed")) return [0, 3];
  return [0];
}

/** Why the binary did not answer `row` itself, or undefined when it did. */
function failure(row: Row, done: Done, outcome: Outcome): string | undefined {
  if (done.error !== undefined) return `binary error: ${done.error.message}`;
  if (done.status === null) return `binary error: killed by ${done.signal ?? "a signal"}`;
  if (isWriteGuardOutput(outcome.stderr)) return "write guard tripped (deferred after write)";
  if (row.launcher !== undefined && expectsFallback(row)) {
    if (done.status !== 97) return `expected Python fallback (exit 97), got ${done.status}`;
    return outcome.stdout === "" && outcome.stderr === ""
      ? undefined
      : "Python fallback printed output";
  }
  if (done.status === 97) return "fell to Python (exit 97)";
  const allowed = allowedExits(row);
  if (!allowed.includes(done.status))
    return `binary error: exit ${done.status}, not ${allowed.join(" or ")}`;
  if (expected(row) === "handled: refusal" && !refusal(outcome))
    return `binary error: exit ${done.status} with lines a refusal does not print`;
  return undefined;
}

function runRow(engine: Engine, row: Row, host: Host, env: Record<string, string>): Ran {
  const { run, done, changed } = host(engine, row.args, env, {
    fallback: row.launcher !== undefined && expectsFallback(row),
    fresh: row.freshHost === true,
  });
  const id = row.freshHost === true ? newHostId(run) : undefined;
  const missingId =
    row.freshHost === true &&
    (id === undefined ||
      !Object.entries(run.files).some(
        ([name, text]) => name.endsWith("/ledger.jsonl") && text.includes(`"host_id":"${id}"`),
      ));
  const why =
    failure(row, done, run.outcome) ??
    (changed
      ? "Python fallback changed the host"
      : missingId
        ? "log did not record a new host id"
        : undefined);
  return { row, run, failure: why, ...run.outcome };
}

const N_EFF_DRIFT_LIMIT = 1e-4;
const N_EFF_FIELD = /("n_eff":\s*)([+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?)/gu;

function isClockedHistoryModelsJson(args: readonly string[]): boolean {
  return (
    args[0] === "history" &&
    args.includes("--models") &&
    args.includes("--json") &&
    !args.some((arg) => arg === "--now" || arg.startsWith("--now="))
  );
}

/**
 * Masks clock-dependent `n_eff` drift within `1e-4` on `history --models --json` runs without
 * `--now`, preserving the rest of stdout byte-for-byte for `differs`.
 */
export function normalizeHistoryModelsDrift(
  native: Run,
  reference: Run,
  args: readonly string[],
): { native: Run; reference: Run } {
  if (!isClockedHistoryModelsJson(args)) return { native, reference };
  if (native.outcome.code !== 0 || reference.outcome.code !== 0) return { native, reference };
  const got = [...native.outcome.stdout.matchAll(N_EFF_FIELD)];
  const want = [...reference.outcome.stdout.matchAll(N_EFF_FIELD)];
  if (got.length === 0 || got.length !== want.length) return { native, reference };
  for (const [index, match] of got.entries()) {
    const a = Number(match[2]);
    const b = Number(want[index]?.[2]);
    if (!Number.isFinite(a) || !Number.isFinite(b) || Math.abs(a - b) > N_EFF_DRIFT_LIMIT) {
      return { native, reference };
    }
  }
  const mask = (text: string): string => text.replaceAll(N_EFF_FIELD, "$1<n_eff>");
  return {
    native: { ...native, outcome: { ...native.outcome, stdout: mask(native.outcome.stdout) } },
    reference: {
      ...reference,
      outcome: { ...reference.outcome, stdout: mask(reference.outcome.stdout) },
    },
  };
}

/** Runs a row the binary answered on Node too, on a fresh host with the same clock. */
function againstNode(
  binary: string,
  ran: Ran,
  host: Host,
  env: Record<string, string>,
  node: Engine,
) {
  if (ran.code === 97) return undefined;
  const reference = host(node, ran.row.args, env, { fresh: ran.row.freshHost === true }).run;
  const pair = normalizeHistoryModelsDrift(ran.run, reference, ran.row.args);
  const found = differs(pair.native, pair.reference);
  if (found === undefined) return undefined;
  const hint = "see vercel-labs/scriptc#5798; pin the command in NODE_SLICES until it is fixed";
  return named(binary, { ...ran, failure: `differs from Node: ${found}` }, hint);
}

/** Lines naming each problem; empty when the binary answers every row the gaps list does not name. */
export function check(
  binary: string,
  rows: readonly Row[],
  gaps: readonly Gap[],
  node: Engine = NODE,
  options: { wrap?: Wrap; released?: boolean; muslSmoke?: boolean } = {},
): string[] {
  const wrap = options.wrap ?? unwrapped;
  const { root, env } = setUp(wrap);
  try {
    const probe = rows.find((row) => row.expect === "retired");
    const handled = coveredRows(rows, options.muslSmoke === true);
    const host = prepareHost(root, env.PATH);
    const installed =
      options.released === true || handled.some((row) => row.launcher !== undefined)
        ? installCandidate(binary, root, env)
        : undefined;
    const native = wrap(installed?.native ?? stageBinary(binary, root), root);
    const launcher = installed === undefined ? native : wrap(installed.launcher, root);
    const problems: string[] = [];
    if (probe !== undefined && runRow(native, probe, host, env).code !== 97)
      problems.push(
        `${probe.args.join(" ")}: a retired row did not reach the Python stub (exit 97)`,
      );
    const listed = listedGaps(gaps, handled, options.muslSmoke === true);
    for (const row of handled) {
      const engine = row.launcher !== undefined ? launcher : native;
      const vars = row.launcher !== undefined ? releasedEnv(env, root, row.args[0], false) : env;
      const nodeEnv = row.launcher !== undefined ? releasedEnv(env, root, row.args[0], true) : env;
      const ran = runRow(engine, row, host, vars);
      const found =
        verdict(binary, ran, listed.has(key(ran.row.args))) ??
        (ran.failure === undefined ? againstNode(binary, ran, host, nodeEnv, node) : undefined);
      listed.delete(key(ran.row.args));
      if (found !== undefined) problems.push(found);
    }
    for (const gap of listed.values())
      problems.push(
        `${gap.args.join(" ")}: not a handled row of must-answer.json; remove it from ${GAPS}`,
      );
    if (options.released === true) {
      const direct = wrap(pythonAt(join(root, "skill/scripts/orch.py")), root);
      problems.push(...checkReleased(rows, host, root, env, launcher, direct));
    }
    return problems;
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

/** Exercise a real action per released command and verify that both entry points honor overrides. */
function checkReleased(
  rows: readonly Row[],
  host: Host,
  root: string,
  env: Record<string, string>,
  launcher: Engine,
  direct: Engine,
): string[] {
  const commands = readReleased(root);
  const oracle = pythonOracle();
  const problems: string[] = [];
  const probes: Row[] = [];
  const entries = [
    ["shell launcher", launcher],
    ["direct Python entry", direct],
  ] as const;
  const staysPython = (engine: Engine, args: string[], vars: Record<string, string>) => {
    const { run, changed } = host(engine, args, vars, { fallback: true });
    const { code, stdout, stderr } = run.outcome;
    return code === 97 && !changed && stdout === "" && stderr === "";
  };
  for (const command of commands) {
    const row = rows.find(
      (candidate) =>
        candidate.args[0] === command &&
        candidate.launcher !== undefined &&
        expected(candidate) === "handled" &&
        !candidate.args.includes("--help") &&
        candidate.freshHost !== true,
    );
    if (row === undefined) {
      problems.push(`add a successful launcher row for released command ${command}`);
      continue;
    }
    probes.push(row);
    const vars = releasedEnv(env, root, command, false);
    const python = host(oracle, row.args, { ...vars, _AO_HANDED_OFF: "1" }).run;
    for (const [name, engine] of entries) {
      const actual = runRow(engine, row, host, vars);
      const why = actual.failure ?? differs(actual.run, python, true);
      if (why !== undefined) problems.push(`${command}: ${name}: ${why}`);
    }
  }
  // A native process could itself fall to Python. The sentinel detects native entry even then.
  const sentinel = join(root, "native-sentinel");
  writeFileSync(sentinel, "#!/bin/sh\nexit 98\n", { mode: 0o700 });
  installCandidate(sentinel, root, env);
  const first = probes[0];
  if (first !== undefined)
    for (const [name, engine] of entries)
      if (host(engine, first.args, releasedEnv(env, root, first.args[0], false)).done.status !== 98)
        problems.push(`the Python-routing sentinel did not start through the ${name}`);
  for (const row of probes) {
    const vars = releasedEnv(env, root, row.args[0], false);
    for (const [name, engine] of entries)
      for (const override of [{ AO_ENGINE: "python" }, { AO_NATIVE: "0" }] as const)
        if (!staysPython(engine, row.args, { ...vars, ...override }))
          problems.push(`${row.args[0]}: ${name} ignored ${Object.keys(override)[0]}`);
  }
  const unreleased = rows.find(
    ({ args, expect }) => expect === "handled" && !commands.includes(args[0] ?? ""),
  );
  if (unreleased === undefined)
    problems.push("keep a handled unreleased row to verify Python routing");
  else
    for (const [name, engine] of entries)
      if (!staysPython(engine, unreleased.args, releasedEnv(env, root, unreleased.args[0], false)))
        problems.push(`${unreleased.args[0]}: ${name} did not stay on Python`);
  return problems;
}

/** What is wrong with one handled row, given whether the gaps list names it. */
function verdict(binary: string, ran: Ran, listed: boolean): string | undefined {
  if (ran.failure === undefined)
    return listed
      ? `${ran.row.args.join(" ")}: answers natively now; remove it from ${GAPS}`
      : undefined;
  if (ran.row.launcher !== undefined)
    return named(
      binary,
      ran,
      ran.code === 97 && !expectsFallback(ran.row)
        ? "check RELEASED in orch-launcher.sh; if the command was removed, update the row in must-answer.json"
        : "inspect the installed launcher route and its expected result",
    );
  if (!listed) return named(binary, ran, `or list it in ${GAPS} with a reason and an owner`);
  // The list holds a known fall to Python; a crash or another exit there is a new failure.
  if (ran.code !== 97)
    return named(binary, ran, `${GAPS} lists it, but only for a fall to Python (exit 97)`);
  return undefined;
}

function named(binary: string, { row, failure: why, stderr }: Ran, hint: string): string {
  const head = stderr.trim().split("\n").slice(0, 3).join(" ~ ").slice(0, 300);
  return [
    `${row.args.join(" ")} [${expected(row)}, stage ${row.stage ?? "?"}]: ${why}`,
    `  stderr: ${head === "" ? "(empty)" : head}`,
    `  repeat: cd engine && node tooling/parity/must-native.ts ${binary} --row '${key(row.args)}'`,
    `  ${hint}`,
  ].join("\n");
}

/** Runs one row and prints all it wrote. */
function repeat(binary: string, row: Row, wrap: Wrap): number {
  const { root, env } = setUp(wrap);
  try {
    const host = prepareHost(root, env.PATH);
    const vars = row.launcher !== undefined ? releasedEnv(env, root, row.args[0], false) : env;
    const nodeEnv = row.launcher !== undefined ? releasedEnv(env, root, row.args[0], true) : env;
    const engine = wrap(
      row.launcher !== undefined
        ? installCandidate(binary, root, env).launcher
        : stageBinary(binary, root),
      root,
    );
    const ran = runRow(engine, row, host, vars);
    const other =
      ran.failure === undefined ? againstNode(binary, ran, host, nodeEnv, NODE) : undefined;
    process.stdout.write(
      `exit ${ran.code}: ${ran.failure ?? (ran.code === 97 ? "reached Python stub" : "answered natively")}\n`,
    );
    process.stdout.write(`${ran.stdout}${ran.stderr}${other ?? ""}\n`);
    return ran.failure === undefined && other === undefined ? 0 : 1;
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

async function main(argv: string[]): Promise<number> {
  const wrap = argv.includes("--no-hide-source") ? unwrapped : hideSource;
  const muslSmoke = argv.includes("--musl-smoke");
  const keyed = argv.includes("--keyed-shared") ? keyedSharesPython : keyedStaysPython;
  const switches = new Set(["--no-hide-source", "--musl-smoke", "--keyed-shared"]);
  const [path = "", flag, only, extra] = argv.filter((arg) => !switches.has(arg));
  if (
    extra !== undefined ||
    path === "" ||
    (flag !== undefined && (flag !== "--row" || only === undefined || muslSmoke))
  ) {
    process.stderr.write(
      "usage: must-native.ts <binary> [--no-hide-source] [--keyed-shared] [--musl-smoke | --row '<args as JSON>']\n",
    );
    return 2;
  }
  // Absolute, so the repeat line works from any folder.
  const binary = resolve(path);
  accessSync(binary, constants.X_OK);
  const rows = readRows();
  if (only !== undefined) {
    const row = rows.find((candidate) => key(candidate.args) === key(JSON.parse(only) as string[]));
    if (row === undefined) throw new Error(`no row of must-answer.json has the args ${only}`);
    return repeat(binary, row, wrap);
  }
  const start = Date.now();
  const problems = [
    ...check(binary, rows, readGaps(), NODE, { wrap, released: true, muslSmoke }),
    ...uncachedLedger(binary, NODE, wrap),
    ...(await keyed(binary, wrap)),
  ];
  const exercised = coveredRows(rows, muslSmoke).length;
  const took = `${((Date.now() - start) / 1000).toFixed(1)} s`;
  process.stdout.write(problems.map((line) => `${line}\n`).join(""));
  process.stdout.write(`must-native: ${exercised} rows, ${problems.length} problems, ${took}\n`);
  return problems.length === 0 ? 0 : 1;
}

if (import.meta.main) process.exitCode = await main(process.argv.slice(2));
