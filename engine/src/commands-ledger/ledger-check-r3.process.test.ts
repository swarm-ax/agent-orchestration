// Round 3 review differentials for `ledger-check` snapshot reader (F1-F3):
// 4300-digit integer guard, JSON nesting depth guard, and raw non-UTF-8 snapshot filenames.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";

import { LEDGER_LOCK } from "../commands/ledger/store.ts";
import { holdLockDb } from "../commands/shared/lock-db.ts";
import { runLedgerCommand } from "./entry.ts";
import { assertNativeRefusal } from "./report-refusal-harness.test.ts";

const orch = new URL("../../../skills/agent-orchestration/scripts/orch.py", import.meta.url);
const NOW = ["--now", "2026-01-02T12:00:00Z"];
const SELECT =
  JSON.stringify({ ts: "2026-01-02T03:04:05Z", event: "select", repo: "app", ref: "PR-1" }) + "\n";
const RUNNING = JSON.stringify({
  repo: "app",
  threads: [{ id: "t1", ref: "PR-1", role: "implementer", state: "running" }],
});
const nest = (depth: number, inside: boolean): string =>
  inside
    ? `{"repo":"app","threads":[{"id":"t1","ref":"PR-1","role":"implementer","state":"running","x":${"[".repeat(depth)}${"]".repeat(depth)}}]}`
    : `${"[".repeat(depth)}${"]".repeat(depth)}`;

type Setup = { home: Record<string, string | Buffer>; after?: (home: string) => void };
const snap = (body: string): Setup => ({
  home: { "ledger.jsonl": SELECT, "plans/p.threads.json": body },
});
const rawName = (neighbour: boolean): Setup => ({
  home: { "ledger.jsonl": SELECT },
  after: (home) => {
    const pdir = join(home, "plans");
    mkdirSync(pdir, { recursive: true });
    writeFileSync(
      Buffer.concat([Buffer.from(pdir + "/"), Buffer.from([0xff]), Buffer.from(".threads.json")]),
      RUNNING,
    );
    if (neighbour) writeFileSync(join(pdir, "\ufffd.threads.json"), "");
  },
});

const handled: [string, Setup][] = [
  [
    "F1 4300-digit integer agrees with Python",
    snap(
      `{"repo":"app","threads":[{"id":"t1","ref":"PR-1","role":"implementer","state":"running"}],"n":${"9".repeat(4300)}}`,
    ),
  ],
];

const deferred: [string, Setup][] = [
  ["F1 4301-digit integer", snap(`{"repo":"app","threads":[],"n":${"9".repeat(4301)}}`)],
  ["F1 6000-digit integer", snap(`{"repo":"app","threads":[],"n":${"9".repeat(6000)}}`)],
  ["F2 depth 50000 top level", snap(nest(50_000, false))],
  ["F2 depth 70000 top level", snap(nest(70_000, false))],
  ["F2 depth 200000 top level", snap(nest(200_000, false))],
  ["F2 depth 50000 inside thread", snap(nest(50_000, true))],
  ["F2 depth 70000 inside thread", snap(nest(70_000, true))],
  ["F2 depth 200000 inside thread", snap(nest(200_000, true))],
  ["F3 raw 0xFF snapshot name alone", rawName(false)],
  ["F3 raw 0xFF snapshot name with U+FFFD neighbour", rawName(true)],
];

const times = (dir: string): string[] =>
  [
    dir,
    ...readdirSync(dir, { recursive: true, encoding: "buffer" }).map((name) =>
      Buffer.concat([Buffer.from(dir + "/"), name]),
    ),
  ]
    .map((path) => `${path.toString()}: ${lstatSync(path, { bigint: true }).mtimeNs}`)
    .sort();

function tree(dir: string): string[] {
  return readdirSync(dir, { recursive: true, encoding: "buffer" })
    .map((name) => {
      const path = Buffer.concat([Buffer.from(dir + "/"), name]);
      const st = lstatSync(path);
      return st.isFile()
        ? `${path.toString("hex")}: ${readFileSync(path, "base64")}`
        : path.toString("hex");
    })
    .sort();
}

function check(setup: Setup, answers: boolean, refuses = false): void {
  const box = mkdtempSync(join(tmpdir(), "ledger-check-r3-"));
  try {
    const home = join(box, "home");
    const work = join(box, "work");
    mkdirSync(home);
    mkdirSync(work);
    for (const [name, body] of Object.entries(setup.home)) {
      mkdirSync(dirname(join(home, name)), { recursive: true });
      writeFileSync(join(home, name), body);
    }
    holdLockDb(join(home, `ledger.jsonl${LEDGER_LOCK}`)).release();
    setup.after?.(home);
    const assetsPath = join(home, "assets.yaml");
    const env: Record<string, string> = {
      PATH: process.env.PATH ?? "",
      HOME: home,
      AGENT_ORCHESTRATION_ASSETS: assetsPath,
      LANG: "C.UTF-8",
      ...(process.env.TZ === undefined ? {} : { TZ: process.env.TZ }),
    };
    const before = tree(box);
    const stamps = times(box);
    const actual = runLedgerCommand("ledger-check", NOW, { cwd: work, assetsPath, env });
    assert.deepEqual(tree(box), before, "the port must never write");
    assert.deepEqual(times(box), stamps, "the port must not touch a file or folder");
    if (refuses) assertNativeRefusal(actual);
    else assert.equal(actual.status, answers ? "handled" : "defer", JSON.stringify(actual));
    if (!answers || actual.status !== "handled") return;
    const python = spawnSync("python3", ["-I", "-B", orch.pathname, "ledger-check", ...NOW], {
      cwd: work,
      env,
      encoding: "utf8",
    });
    assert.deepEqual(
      [actual.exitCode, actual.stdout, actual.stderr],
      [python.status, python.stdout, python.stderr],
    );
    assert.deepEqual(tree(box), before, "the oracle must not write for a handled case");
  } finally {
    rmSync(box, { recursive: true, force: true });
  }
}

for (const [name, setup] of handled)
  await test(`ledger-check r3 answers: ${name}`, () => check(setup, true));
for (const [name, setup] of deferred) {
  const refuses = name.startsWith("F3");
  await test(`ledger-check r3 ${refuses ? "refuses" : "defers"}: ${name}`, () =>
    check(setup, false, refuses));
}
