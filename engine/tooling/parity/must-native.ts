// Every `handled` row of host-shape/must-answer.json through a native binary, on the host that
// must-answer.process.test.ts builds. The binary runs as the skill launcher runs it: `AO_PYTHON_CLI`
// names a copy of the skill whose orch.py only exits 97, so exit 97 means the row fell to Python.
// A retired row runs first and must reach that stub. A handled row that falls, crashes, exits with a
// code its kind does not allow, or refuses with other lines fails the step. host-shape/native-gaps.json
// excuses only a listed row that still falls to Python, and a listed row that answers must leave it.
//
//   node tooling/parity/must-native.ts <binary> [--row '<args as JSON>']
import { spawnSync } from "node:child_process";
import {
  accessSync,
  chmodSync,
  constants,
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

import { buildHost, refusal, type Outcome } from "../../src/slice-router/host-shape/tree.ts";
import { scratchRoot } from "../scratch-root.ts";
import { isWriteGuardOutput } from "./write-guard.ts";

export type Row = { args: string[]; expect: string; stage?: number };
export type Gap = { args: string[]; reason: string; owner: string };
type Ran = Outcome & { row: Row; failure: string | undefined };

const shape = fileURLToPath(new URL("../../src/slice-router/host-shape/", import.meta.url));
const skill = fileURLToPath(new URL("../../../skills/agent-orchestration/", import.meta.url));
const GAPS = "src/slice-router/host-shape/native-gaps.json";
const key = (args: readonly string[]): string => JSON.stringify(args);

export function readRows(): Row[] {
  return JSON.parse(readFileSync(join(shape, "must-answer.json"), "utf8")) as Row[];
}

export function readGaps(): Gap[] {
  return JSON.parse(readFileSync(join(shape, "native-gaps.json"), "utf8")) as Gap[];
}

/** A scratch folder with a `gh` that always fails and a skill copy whose orch.py exits 97. */
function setUp(): { root: string; env: Record<string, string> } {
  const root = mkdtempSync(join(scratchRoot(), "must-native-"));
  const home = join(root, "box/home");
  mkdirSync(join(root, "bin"));
  writeFileSync(join(root, "bin/gh"), "#!/bin/sh\nexit 1\n");
  chmodSync(join(root, "bin/gh"), 0o755);
  cpSync(skill, join(root, "skill"), { recursive: true });
  writeFileSync(join(root, "skill/scripts/orch.py"), "import sys\nsys.exit(97)\n");
  const env = {
    PATH: `${join(root, "bin")}:${process.env.PATH ?? ""}`,
    HOME: home,
    XDG_STATE_HOME: join(home, ".local/state"),
    LANG: "C.UTF-8",
    CLAUDECODE: "1",
    GIT_EDITOR: "true",
    CLAUDE_CODE_SESSION_ID: "00000000-0000-4000-8000-000000000001",
    T3CODE_THREAD_ID: "t-1",
    AO_ENGINE: "ts",
    AO_PYTHON_CLI: join(root, "skill/scripts/orch.py"),
  };
  return { root, env };
}

/** Why the binary did not answer `row` itself, or undefined when it did. */
function failure(
  row: Row,
  done: ReturnType<typeof spawnSync>,
  outcome: Outcome,
): string | undefined {
  if (done.error !== undefined) return `binary error: ${done.error.message}`;
  if (done.status === null) return `binary error: killed by ${done.signal ?? "a signal"}`;
  if (done.status === 97) return "fell to Python (exit 97)";
  if (isWriteGuardOutput(outcome.stderr)) return "write guard tripped (deferred after write)";
  const allowed = row.expect === "handled: refusal" ? [1, 2] : [0];
  if (!allowed.includes(done.status))
    return `binary error: exit ${done.status}, not ${allowed.join(" or ")}`;
  if (row.expect === "handled: refusal" && !refusal(outcome))
    return `binary error: exit ${done.status} with lines a refusal does not print`;
  return undefined;
}

function runRow(binary: string, row: Row, root: string, env: Record<string, string>): Ran {
  const box = join(root, "box");
  const now = `${new Date(Date.now() - 60_000).toISOString().slice(0, 19)}+00:00`;
  const shas = buildHost(box, now, env.PATH ?? "");
  const args = row.args.map((arg) =>
    arg.replaceAll("{base}", shas.base).replaceAll("{head}", shas.head).replaceAll("{box}", box),
  );
  const done = spawnSync(resolve(binary), args, {
    cwd: join(box, "orchard"),
    env,
    input: "",
    encoding: "utf8",
    timeout: 30_000,
  });
  // A spawn error leaves both streams null, though Node's types say string.
  const streams: { stdout: string | null; stderr: string | null } = done;
  const outcome = { code: done.status, stdout: streams.stdout ?? "", stderr: streams.stderr ?? "" };
  return { row, failure: failure(row, done, outcome), ...outcome };
}

/** Lines naming each problem; empty when the binary answers every row the gaps list does not name. */
export function check(binary: string, rows: readonly Row[], gaps: readonly Gap[]): string[] {
  const { root, env } = setUp();
  try {
    const probe = rows.find((row) => row.expect === "retired");
    const handled = rows.filter((row) => row.expect.startsWith("handled"));
    const problems: string[] = [];
    if (probe !== undefined && runRow(binary, probe, root, env).code !== 97)
      problems.push(
        `${probe.args.join(" ")}: a retired row did not reach the Python stub (exit 97)`,
      );
    const listed = new Map(gaps.map((gap) => [key(gap.args), gap]));
    for (const ran of handled.map((row) => runRow(binary, row, root, env))) {
      const found = verdict(binary, ran, listed.has(key(ran.row.args)));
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
  if (!listed) return named(binary, ran, `or list it in ${GAPS} with a reason and an owner`);
  // The list holds a known fall to Python; a crash or another exit there is a new failure.
  if (ran.code !== 97)
    return named(binary, ran, `${GAPS} lists it, but only for a fall to Python (exit 97)`);
  return undefined;
}

function named(binary: string, { row, failure: why, stderr }: Ran, hint: string): string {
  const head = stderr.trim().split("\n").slice(0, 3).join(" ~ ").slice(0, 300);
  return [
    `${row.args.join(" ")} [${row.expect}, stage ${row.stage ?? "?"}]: ${why}`,
    `  stderr: ${head === "" ? "(empty)" : head}`,
    `  repeat: cd engine && node tooling/parity/must-native.ts ${binary} --row '${key(row.args)}'`,
    `  ${hint}`,
  ].join("\n");
}

/** Runs one row and prints all it wrote. */
function repeat(binary: string, row: Row): number {
  const { root, env } = setUp();
  try {
    const ran = runRow(binary, row, root, env);
    process.stdout.write(`exit ${ran.code}: ${ran.failure ?? "answered natively"}\n`);
    process.stdout.write(`${ran.stdout}${ran.stderr}`);
    return ran.failure === undefined ? 0 : 1;
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

// The ordinary host may defer calibration to the Python cache before reaching the native formatter.
function uncachedCalibration(binary: string): string[] {
  const { root, env } = setUp();
  try {
    const dir = join(root, "box/home/.config/agent-orchestration");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "assets.yaml"), "version: 1\n");
    // Keep the evidence age stable for both clocks and away from rounding boundaries.
    const now = Date.now();
    const rows = Array.from({ length: 6 }, (_, i) =>
      ["select", "complete"].map((event, index) =>
        JSON.stringify({
          event,
          ts: new Date(now - (25 - index) * 3_600_000).toISOString(),
          repo: "orchard",
          ref: `item-${i}`,
          role: "implementer",
          provider: "pool-a",
          model: "model-a",
          effort: "high",
          complexity: "standard",
          risk: "low",
          ...(index === 1 ? { outcome: "failed" } : {}),
        }),
      ),
    );
    writeFileSync(join(dir, "ledger.jsonl"), rows.flat().join("\n") + "\n");
    const problems: string[] = [];
    for (const clock of [[], ["--now", new Date(now).toISOString()]]) {
      for (const withCheck of [false, true]) {
        const args = ["history", "--calibration", ...(withCheck ? ["--check"] : []), ...clock];
        const done = spawnSync(binary, args, {
          cwd: root,
          env: { ...env, AO_LEDGER_CACHE: "0" },
          encoding: "utf8",
          timeout: 30_000,
        });
        if (
          done.status !== 0 ||
          !done.stdout.includes(withCheck ? "6 predictions" : "6 finished attempts")
        )
          problems.push(
            `AO_LEDGER_CACHE=0 ${args.join(" ")}: ${done.signal ?? done.error?.message ?? "unexpected output or exit " + done.status}`,
          );
      }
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
  const problems = [...check(binary, rows, readGaps()), ...uncachedCalibration(binary)];
  const handled = rows.filter((row) => row.expect.startsWith("handled")).length;
  const took = `${((Date.now() - start) / 1000).toFixed(1)} s`;
  process.stdout.write(problems.map((line) => `${line}\n`).join(""));
  process.stdout.write(
    `must-native: ${handled} handled rows, ${problems.length} problems, ${took}\n`,
  );
  return problems.length === 0 ? 0 : 1;
}

if (import.meta.main) process.exitCode = main(process.argv.slice(2));
