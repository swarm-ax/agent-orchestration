// Every `handled` row of host-shape/must-answer.json through a native binary, on the host that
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
// reach the stub silently and leave the host unchanged.
//
//   node tooling/parity/must-native.ts <binary> [--row '<args as JSON>']
import { accessSync, constants, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

import {
  comparable,
  newHostId,
  refusal,
  type Outcome,
  type Run,
} from "../../src/slice-router/host-shape/tree.ts";
import {
  installCandidate,
  launch,
  prepareHost,
  releasedEnv,
  seen,
  setUp,
  type Done,
  type Engine,
  type Host,
} from "./must-native-host.ts";
import { isWriteGuardOutput } from "./write-guard.ts";

export type Row = {
  args: string[];
  expect: string;
  stage?: number;
  launcher?: true | "handled";
  freshHost?: true;
};
export type Gap = { args: string[]; reason: string; owner: string };
type Ran = Outcome & { row: Row; failure: string | undefined; run: Run };
export type { Engine } from "./must-native-host.ts";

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

// CLI-level help can answer before the dispatcher that must-answer.process.test.ts calls.
const expected = (row: Row): string => (row.launcher === "handled" ? "handled" : row.expect);
const expectsFallback = (row: Row): boolean => expected(row).startsWith("deferred: ");
const covered = (row: Row): boolean =>
  expected(row).startsWith("handled") || row.launcher !== undefined;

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
  const allowed =
    expected(row) === "handled: refusal" ? [1, 2] : row.args[0] === "defer" ? [0, 5] : [0];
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

function firstDiff(binary: string, node: string): string | undefined {
  if (binary === node) return undefined;
  const [a, b] = [binary.split("\n"), node.split("\n")];
  let at = 0;
  while (a[at] === b[at]) at++;
  return `line ${at + 1}: binary ${JSON.stringify(a[at] ?? "")} vs node ${JSON.stringify(b[at] ?? "")}`;
}

/** The first difference in exit code, stdout, stderr or written files; undefined when they match. */
export function differs(native: Run, node: Run): string | undefined {
  const [a, b] = [comparable(native, false), comparable(node, false)];
  if (a.outcome.code !== b.outcome.code)
    return `exit ${a.outcome.code} (binary) vs ${b.outcome.code} (node)${b.outcome.code === 97 ? ": Node fell to Python, so there is no reference answer" : ""}`;
  for (const stream of ["stdout", "stderr"] as const) {
    const found = firstDiff(a.outcome[stream], b.outcome[stream]);
    if (found !== undefined) return `${stream} ${found}`;
  }
  const names = Object.keys({ ...a.files, ...b.files });
  const file = names.find((name) => a.files[name] !== b.files[name]);
  return file === undefined ? undefined : `written file ${file} differs`;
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
  const found = differs(
    ran.run,
    host(node, ran.row.args, env, { fresh: ran.row.freshHost === true }).run,
  );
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
): string[] {
  const { root, env } = setUp();
  try {
    const probe = rows.find((row) => row.expect === "retired");
    const handled = rows.filter(covered);
    const host = prepareHost(root, env.PATH);
    const native = { file: resolve(binary), lead: [] };
    const launcher = handled.some((row) => row.launcher !== undefined)
      ? installCandidate(binary, root, env)
      : undefined;
    const problems: string[] = [];
    if (probe !== undefined && runRow(native, probe, host, env).code !== 97)
      problems.push(
        `${probe.args.join(" ")}: a retired row did not reach the Python stub (exit 97)`,
      );
    const listed = new Map(gaps.map((gap) => [key(gap.args), gap]));
    for (const row of handled) {
      const engine = row.launcher !== undefined ? (launcher ?? native) : native;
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
    return problems;
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

/** What is wrong with one handled row, given whether the gaps list names it. */
function verdict(binary: string, ran: Ran, listed: boolean): string | undefined {
  if (ran.failure === undefined)
    return listed
      ? `${ran.row.args.join(" ")}: answers natively now; remove it from ${GAPS}`
      : undefined;
  if (ran.row.launcher !== undefined)
    return named(binary, ran, "inspect the installed launcher route and its expected result");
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
function repeat(binary: string, row: Row): number {
  const { root, env } = setUp();
  try {
    const host = prepareHost(root, env.PATH);
    const vars = row.launcher !== undefined ? releasedEnv(env, root, row.args[0], false) : env;
    const nodeEnv = row.launcher !== undefined ? releasedEnv(env, root, row.args[0], true) : env;
    const engine =
      row.launcher !== undefined
        ? installCandidate(binary, root, env)
        : { file: resolve(binary), lead: [] };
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

type Case = { ledger: string; args: string[]; want: string };
const ITEM = { repo: "orchard", role: "implementer", provider: "pool-a", effort: "high" };

/** The select and complete lines of one attempt. */
function attempt(
  n: number,
  model: string,
  times: string[],
  outcome: string,
  strata = "standard/low",
) {
  const [complexity, risk] = strata.split("/");
  const item = { ...ITEM, model, ref: `item-${n}`, run_id: `run-${n}`, complexity, risk };
  return [
    { event: "select", ts: times[0], ...item },
    { event: "complete", ts: times[1], ...item, outcome },
  ].map((row) => JSON.stringify(row));
}

function ledgerCases(): Case[] {
  // Keep the evidence age stable for both clocks and away from rounding boundaries.
  const now = Date.now();
  const ago = (hours: number): string => new Date(now - hours * 3_600_000).toISOString();
  const aged = Array.from({ length: 6 }, (_, i) =>
    attempt(i, "model-a", [ago(25), ago(24)], "failed"),
  );
  // Wall times of 7.5 s and 22.5 s, strata of unequal size and one failure make every figure a
  // fraction: the arithmetic a miscompiled sum turns into a wrong number.
  const at = (seconds: string): string[] => [
    "2026-12-01T10:00:00+00:00",
    `2026-12-01T10:00:${seconds}+00:00`,
  ];
  const [short, long] = [at("07.500000"), at("22.500000")];
  const decimal = [
    attempt(1, "model-b", short, "ok", "standard/high"),
    attempt(2, "model-a", long, "ok", "standard/high"),
    attempt(3, "model-a", short, "failed", "standard/high"),
    attempt(4, "model-b", long, "ok", "hard/medium"),
    attempt(5, "model-a", short, "ok", "hard/medium"),
    attempt(6, "model-b", short, "ok", "frontier/low"),
    attempt(7, "model-a", long, "ok", "frontier/low"),
  ];
  const text = (rows: string[][]): string => rows.flat().join("\n") + "\n";
  const pinned = ["--now", "2026-12-10T00:00:00+00:00"];
  const cases: Case[] = [];
  for (const clock of [[], ["--now", new Date(now).toISOString()]])
    for (const withCheck of [false, true])
      cases.push({
        ledger: text(aged),
        args: ["history", "--calibration", ...(withCheck ? ["--check"] : []), ...clock],
        want: withCheck ? "6 predictions" : "6 finished attempts",
      });
  const [calibration, compare] = [["--calibration"], ["--compare", "model-a,model-b"]];
  return [
    ...cases,
    { ledger: text(decimal), args: ["history", ...calibration, ...pinned], want: "7 finished" },
    { ledger: text(decimal), args: ["history", ...compare, ...pinned], want: "model-a" },
  ];
}

// The ordinary host may defer calibration and comparison to the Python cache before reaching the
// native formatter; each case runs without it, on the binary and on Node.
function uncachedLedger(binary: string, node: Engine = NODE): string[] {
  const { root, env } = setUp();
  try {
    const box = join(root, "box");
    const dir = join(box, "home/.config/agent-orchestration");
    const problems: string[] = [];
    for (const { ledger, args, want } of ledgerCases()) {
      const side = (engine: Engine) => {
        rmSync(box, { recursive: true, force: true });
        mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, "assets.yaml"), "version: 1\n");
        writeFileSync(join(dir, "ledger.jsonl"), ledger);
        const vars = { ...env, AO_LEDGER_CACHE: "0" };
        return seen(box, env.PATH, args, () => launch(engine, args, root, vars));
      };
      const native = side({ file: binary, lead: [] });
      const label = `AO_LEDGER_CACHE=0 ${args.join(" ")}`;
      if (native.done.status !== 0 || !native.run.outcome.stdout.includes(want)) {
        const why = native.done.signal ?? native.done.error?.message;
        problems.push(`${label}: ${why ?? "unexpected output or exit " + native.done.status}`);
        continue;
      }
      const found = differs(native.run, side(node).run);
      if (found !== undefined) problems.push(`${label}: differs from Node: ${found}`);
    }
    return problems;
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function main([path = "", flag, only]: string[]): number {
  if (path === "" || (flag !== undefined && (flag !== "--row" || only === undefined))) {
    process.stderr.write("usage: must-native.ts <binary> [--row '<args as JSON>']\n");
    return 2;
  }
  // Absolute, so the repeat line works from any folder.
  const binary = resolve(path);
  accessSync(binary, constants.X_OK);
  const rows = readRows();
  if (only !== undefined) {
    const row = rows.find((candidate) => key(candidate.args) === key(JSON.parse(only) as string[]));
    if (row === undefined) throw new Error(`no row of must-answer.json has the args ${only}`);
    return repeat(binary, row);
  }
  const start = Date.now();
  const problems = [...check(binary, rows, readGaps()), ...uncachedLedger(binary)];
  const exercised = rows.filter(covered).length;
  const took = `${((Date.now() - start) / 1000).toFixed(1)} s`;
  process.stdout.write(problems.map((line) => `${line}\n`).join(""));
  process.stdout.write(`must-native: ${exercised} rows, ${problems.length} problems, ${took}\n`);
  return problems.length === 0 ? 0 : 1;
}

if (import.meta.main) process.exitCode = main(process.argv.slice(2));
