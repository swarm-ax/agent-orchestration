import { spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, readdirSync, rmSync, lstatSync, realpathSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { join, resolve } from "node:path";
import { performance } from "node:perf_hooks";

import { pythonRegex } from "../parity/regex.ts";
import { MAX_TRACE_BYTES } from "./sanitize.ts";
import { compareReplay, type Parity, type ReplayRow } from "./shadow.ts";

const specs: Record<string, string[]> = {
  backlog: ["backlog", "--repo", "fixture", "--repo-dir", ".", "--plans-dir", "plans"],
  tick: ["tick", "--plans-dir", "plans", "--snapshot", "snapshot.json", "--repo", "."],
  "land-check": ["land-check", "--plan", "--ref", "fixture", "--risk", "low", "--repo", "."],
};

function rejectLinks(path: string): void {
  const stat = lstatSync(path);
  if (stat.isSymbolicLink()) throw new Error("Fixture symlinks are not allowed");
  if (stat.isDirectory()) for (const name of readdirSync(path)) rejectLinks(join(path, name));
  else if (!stat.isFile()) throw new Error("Fixture must contain only regular files");
}

const isoTimestamp = pythonRegex(
  String.raw`\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)`,
);

function normalizeCommand(
  id: string,
  stdout: string,
  stderr: string,
  status: number,
  dir: string,
  duration: number,
): ReplayRow {
  const normalize = (text: string) =>
    text
      .replaceAll(dir, "<fixture>")
      .split(isoTimestamp)
      .join("<timestamp>")
      .replaceAll("\r\n", "\n");
  const output = normalize(stdout),
    error = normalize(stderr);
  return {
    id,
    result: status,
    action: output.split("\n").find((line) => line.startsWith("action:")) ?? null,
    hold: output.split("\n").some((line) => line.startsWith("hold ")),
    output: { stdout: output, stderr: error },
    calls: 1,
    bytes: Buffer.byteLength(stdout) + Buffer.byteLength(stderr),
    duration_ms: duration,
  };
}

function rejectProtectedFixture(fixture: string): void {
  const protectedDir = join(userInfo().homedir, ".config", "agent-orchestration");
  if (
    fixture === "/" ||
    fixture === protectedDir ||
    protectedDir.startsWith(fixture + "/") ||
    fixture.startsWith(protectedDir + "/")
  )
    throw new Error("Fixture overlaps local configuration");
}

export function compareCommands(options: {
  fixture: string;
  orch: string;
  candidate?: string[] | undefined;
  command: string;
  timeout: number;
  maxBytes: number;
  maxDiffs: number;
}): Parity & { total_rows: number } {
  if (
    !(options.command === "all" || Object.hasOwn(specs, options.command)) ||
    options.timeout < 1 ||
    options.maxBytes < 1 ||
    options.maxBytes > MAX_TRACE_BYTES ||
    options.candidate?.length === 0
  )
    throw new Error("Invalid arguments");
  const fixture = realpathSync(resolve(options.fixture)),
    orch = resolve(options.orch);
  rejectProtectedFixture(fixture);
  rejectLinks(fixture);
  const root = mkdtempSync(join(tmpdir(), "replay-"));
  try {
    const rows: [ReplayRow[], ReplayRow[]] = [[], []];
    for (const name of options.command === "all" ? Object.keys(specs) : [options.command]) {
      for (const side of [0, 1]) {
        const dir = join(root, `${name}-${side}`);
        cpSync(fixture, dir, { recursive: true });
        const executable = side === 1 && options.candidate ? options.candidate : ["python3", orch];
        const program = executable[0];
        const args = specs[name];
        if (program === undefined || args === undefined) throw new Error("Invalid command");
        const started = performance.now();
        const result = spawnSync(program, [...executable.slice(1), ...args], {
          cwd: dir,
          env: {
            PATH: process.env.PATH ?? "/usr/bin:/bin",
            HOME: dir,
            AGENT_ORCHESTRATION_ASSETS: join(dir, "assets.yaml"),
            AGENT_ORCHESTRATION_LEDGER: join(dir, "ledger.jsonl"),
            LANG: "C.UTF-8",
          },
          encoding: "utf8",
          stdio: ["ignore", "pipe", "pipe"],
          timeout: options.timeout,
          maxBuffer: options.maxBytes,
        });
        if (
          result.error ||
          result.status === null ||
          Buffer.byteLength(result.stdout) + Buffer.byteLength(result.stderr) > options.maxBytes
        )
          throw new Error("Subprocess failed or exceeded limits");
        (side === 0 ? rows[0] : rows[1]).push(
          normalizeCommand(
            name,
            result.stdout,
            result.stderr,
            result.status,
            dir,
            performance.now() - started,
          ),
        );
      }
    }
    return { ...compareReplay(rows[0], rows[1], options.maxDiffs), total_rows: rows[0].length };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}
