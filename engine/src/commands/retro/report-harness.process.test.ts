// The sandbox of the `retro-check` report's differential tests: a synthetic host with assets, a plans
// folder, a ledger with archives and a checkout. Python and the port run on the same files, and
// neither may change one. With `ORCH_BIN` naming a compiled engine, that program answers in place of
// the port in this process: Node forgives casts that crash there.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";

import { guardDefer } from "../../../tooling/parity/write-guard.ts";
import { git, root, tree } from "../ledger/harness.process.test.ts";
import { runRetroUpstream, type RetroCommandResult } from "./entry.ts";

// The report counts days in UTC only, so the cases run in it whatever zone this host has.
process.env.TZ = "UTC";

export const NOW = "2026-01-10T12:00:00+00:00";
export const ARCHIVE = "ledger.jsonl.archive-000000000000000";
export type Host = {
  /** Files beside the ledger. */
  home?: Record<string, string | Buffer>;
  /** Files of the working directory. */
  work?: Record<string, string>;
  /** The `origin` of a checkout in the working directory. */
  origin?: string;
  env?: Record<string, string>;
  setup?: (box: { home: string; work: string }) => void;
  /** Compared in place of the wall clock; `false` leaves `--now` out. */
  now?: string | false;
  /** Runs around the port's call, as another writer of the ledger; the tree then changes. */
  meanwhile?: (home: string, run: () => RetroCommandResult) => RetroCommandResult;
};
export const line = (fields: Record<string, unknown>): string =>
  JSON.stringify({ ts: "2026-01-09T00:00:00+00:00", repo: "app", ...fields }) + "\n";
export const ledger = (...lines: string[]): Host => ({ home: { "ledger.jsonl": lines.join("") } });
export const withAssets = (assets: string, ...lines: string[]): Host => ({
  home: { "assets.yaml": assets, "ledger.jsonl": lines.join("") },
});
export const start = (ts: string, more: Record<string, unknown> = {}): string =>
  line({ ts, event: "retro", phase: "start", claim: "one", ...more });
export const close = (ts: string, more: Record<string, unknown> = {}): string =>
  line({ ts, event: "retro", claim: "one", ...more });
export const LIVE = start("2026-01-10T07:00:00+00:00");
export const DONE = start("2026-01-08T01:00:00+00:00") + close("2026-01-08T02:00:00+00:00");

/** No folder of it holds the optional store's command, which the package's own `bin` has. */
const PATH = (process.env.PATH ?? "")
  .split(":")
  .filter((dir) => !existsSync(join(dir, "swarmready")))
  .join(":");

const SCRIPTS = "agent-orchestration/scripts/orch.py";
const ORACLE = join(root, "skills", SCRIPTS);
export const binary = process.env.ORCH_BIN ?? "";
const HANDED_OVER = 97;
let stubs = "";

/** A copy of the skill whose Python only tells that the program handed over. */
function stub(): string {
  if (stubs === "") {
    stubs = mkdtempSync(join(tmpdir(), "retro-stub-"));
    process.on("exit", () => rmSync(stubs, { recursive: true, force: true }));
    const from = join(root, "skills/agent-orchestration");
    cpSync(from, join(stubs, "agent-orchestration"), { recursive: true });
    writeFileSync(join(stubs, SCRIPTS), `import sys\nsys.exit(${HANDED_OVER})\n`);
  }
  return join(stubs, SCRIPTS);
}

type Env = Record<string, string>;
/** The compiled program's answer; it does not tell the reason of a clean hand-over. */
function compiled(argv: readonly string[], cwd: string, env: Env): RetroCommandResult {
  const own = { ...env, AO_ENGINE: "ts", AO_PYTHON_CLI: stub() };
  const done = spawnSync(binary, argv, { cwd, env: own, encoding: "utf8" });
  const { status, stdout, stderr } = done;
  if (status !== HANDED_OVER) return { status: "handled", exitCode: status ?? -1, stdout, stderr };
  assert.deepEqual([stdout, stderr], ["", ""], "a hand-over prints nothing");
  return { status: "defer", reason: "" };
}

export type Seen = { port: RetroCommandResult; python: () => ReturnType<typeof spawnSync> };

/** Builds `host`, runs `check` on it and proves that nothing in it changed. */
export function onHost(args: readonly string[], host: Host, check: (seen: Seen) => void): void {
  const base = mkdtempSync(join(tmpdir(), "retro-report-"));
  const [home, work] = [join(base, "home"), join(base, "app")];
  try {
    for (const [dir, files] of [
      [home, host.home ?? {}],
      [work, host.work ?? {}],
    ] as const) {
      mkdirSync(dir);
      for (const [name, body] of Object.entries(files)) {
        mkdirSync(dirname(join(dir, name)), { recursive: true });
        writeFileSync(join(dir, name), body);
      }
    }
    if (host.origin !== undefined) {
      const box = { base, home, work, assets: "" };
      git(box, "init", "-q", "-b", "main");
      git(box, "remote", "add", "origin", host.origin);
    }
    host.setup?.({ home, work });
    const assetsPath = join(home, "assets.yaml");
    const env: Record<string, string> = {
      PATH,
      HOME: home,
      LANG: "C.UTF-8",
      AGENT_ORCHESTRATION_ASSETS: assetsPath,
      ...(process.env.TZ === undefined ? {} : { TZ: process.env.TZ }),
      ...host.env,
    };
    const run = [...args, ...(host.now === false ? [] : ["--now", host.now ?? NOW])];
    const before = tree(base);
    const call = (): RetroCommandResult =>
      binary === ""
        ? guardDefer(["retro-check", ...run], () =>
            runRetroUpstream("retro-check", run, { cwd: work, assetsPath, env }),
          )
        : compiled(["retro-check", ...run], work, env);
    const port = host.meanwhile?.(home, call) ?? call();
    const left = host.meanwhile === undefined ? before : tree(base);
    assert.deepEqual(tree(base), left, "the port must not write");
    check({
      port,
      python: () => {
        const done = spawnSync("python3", [ORACLE, "retro-check", ...run], {
          cwd: work,
          env: { ...env, _AO_HANDED_OFF: "1" },
          encoding: "utf8",
        });
        assert.deepEqual(tree(base), left, "the oracle must not write");
        return done;
      },
    });
  } finally {
    // A case may have closed a folder.
    spawnSync("chmod", ["-R", "u+rwx", base]);
    rmSync(base, { recursive: true, force: true });
  }
}

export type Case = [name: string, args: string[], host: Host, expected: string | RegExp];

/** Python's bytes, which must hold `text`, so a case cannot pass on an answer it is not about. */
export async function answers(cases: readonly Case[]): Promise<void> {
  for (const [name, args, host, text] of cases)
    await test(`retro-check report answers: ${name}`, () =>
      onHost(args, host, ({ port, python }) => {
        const { status, stdout, stderr } = python();
        assert.deepEqual(port, { status: "handled", exitCode: status, stdout, stderr });
        if (typeof text === "string") assert.ok(String(stdout).includes(text), String(stdout));
        else assert.match(String(stdout), text);
      }));
}

/** The port hands over for exactly `reason`; a compiled one may answer, as in its own zone. */
export async function defers(cases: readonly Case[]): Promise<void> {
  for (const [name, args, host, reason] of cases)
    await test(`retro-check report defers: ${name}`, () =>
      onHost(args, host, ({ port, python }) => {
        if (binary === "") return assert.deepEqual(port, { status: "defer", reason });
        if (port.status === "defer") return;
        const { status, stdout, stderr } = python();
        assert.deepEqual(port, { status: "handled", exitCode: status, stdout, stderr });
      }));
}

// Rows, settings and hosts the cases are built from.
export const APP = ["--repo", "app"];
export const FULL = [...APP, "--full"];
export const HERE = [...APP, "--repo-dir", "."];
export const RUNNING = "action: retro already running (started 2026-01-10T07:00:00+00:00)\n";
export const QUIET =
  "ok: no retro for app yet (0 new friction row(s), no P0/P1; a retro starts at 3 or any P0/P1)\n";
export const RANKING = "backlog advice needs the ranking";
export const ODD_ASSETS = "assets need Python to read";

export const select = (ref: unknown, more: Record<string, unknown> = {}): string =>
  line({ event: "select", ref, role: "implementer", ...more });
export const complete = (ref: unknown, more: Record<string, unknown> = {}): string =>
  line({ event: "complete", ref, role: "implementer", ...more });
export const friction = (more: Record<string, unknown> = {}): string =>
  line({ event: "friction", severity: "P2", ...more });
export const dispatch = (more: Record<string, unknown> = {}): string =>
  line({ event: "dispatch", ref: "#1", ts: "2026-01-10T08:00:00+00:00", ...more });
export const exempt = (more: Record<string, unknown> = {}): string =>
  dispatch({ event: "dispatch-exempt", ...more });
export const gate = (reason: string, item: string, more: Record<string, unknown> = {}): string =>
  line({ event: "gate", gate: "land-check", ref: `app/${item}`, reason, repo: undefined, ...more });
export const cleared = (...items: string[]): string =>
  items.map((item) => gate("preflight", item) + gate("resolved-exception", item)).join("");
/** The assets file the skill ships, without its pin of the Python engine, as it tells to turn it on. */
export const EXAMPLE = readFileSync(
  join(root, "skills/agent-orchestration/assets/assets.example.yaml"),
  "utf8",
).replace("engine: python ", "engine: hybrid ");
export const prefs = (body: string): string => `preferences:\n${body}`;
export const retro = (...settings: string[]): string =>
  prefs(`  retro:\n${settings.map((text) => `    ${text}\n`).join("")}`);
export const ALIASES = prefs("  ledger:\n    repo_aliases: {old-app: app, wt-7: app}\n");
export const policy = (
  text: string,
  origin = "https://github.com/team/app",
  more: Host = {},
): Host => ({
  ...more,
  origin,
  work: { "AGENTS.md": `## Orchestration\n\n${text}\n` },
});
export const snapshot = (
  more: Record<string, unknown>,
  thread: Record<string, unknown> = {},
): string =>
  JSON.stringify({
    repo: "app",
    threads: [{ id: "t1", ref: "#5", role: "implementer", state: "running", ...thread }],
    ...more,
  });
export const planned = (text: string, ...lines: string[]): Host => ({
  home: { "plans/road.threads.json": text, "ledger.jsonl": lines.join("") },
});
export const days = (old: number, fresh: number, more: Record<string, unknown> = {}): string =>
  Array.from({ length: old + fresh }, (_, at) =>
    line({ event: "note", ts: `2026-01-${at < old ? "09" : "10"}T11:50:00+00:00`, ...more }),
  ).join("");
export const pad = (count: number): string =>
  `${JSON.stringify({ event: "usage", ts: "2026-01-09T00:00:00Z", note: "x".repeat(2000) })}\n`.repeat(
    count,
  );
