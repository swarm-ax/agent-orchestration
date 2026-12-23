// Differential test against the Python oracle for A3a (#617): Python's real `_store_imported_report`
// (orch_review_rounds.py) and `put_file` (orch_evidence_sink.py), with a fake `swarmready` that logs
// each call, against `storeCouldAct`. Where the port says the store cannot act, Python printed nothing,
// created nothing and ran no store. Where the settings are absent and it says the store could act,
// Python acted. Any other setting defers whatever Python does with it.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

import { parseAssets } from "../../core/assets.ts";
import { pyWhich, storeCouldAct } from "./evidence-store.ts";
import { Defer } from "./report-text.ts";
import { python } from "./turn-harness.process.test.ts";

const temp = mkdtempSync(join(tmpdir(), "ao-evidence-diff-"));
after(() => rmSync(temp, { recursive: true, force: true }));
const LOG = join(temp, "store.log");
const [bin, empty, plain, dir, work, first] = ["bin", "empty", "plain", "dir", "w", "first"].map(
  (name) => {
    const at = join(temp, name);
    mkdirSync(at);
    return at;
  },
) as [string, string, string, string, string, string];
const STORE = `#!/bin/sh\necho "$@" >> '${LOG}'\nexit 0\n`;
writeFileSync(join(bin, "swarmready"), STORE, { mode: 0o755 });
writeFileSync(join(first, "swarmready"), STORE, { mode: 0o755 });
writeFileSync(join(plain, "swarmready"), STORE, { mode: 0o644 });
mkdirSync(join(dir, "swarmready"));
const REPORT = join(temp, "r.md");
writeFileSync(REPORT, "VERDICT: clean\n");

const body = String.raw`
import argparse, contextlib, io, shutil

@contextlib.contextmanager
def environ(**values):
    saved = {key: os.environ.get(key) for key in values}
    for key, value in values.items():
        if value is None:
            os.environ.pop(key, None)
        else:
            os.environ[key] = value
    try:
        yield
    finally:
        for key, value in saved.items():
            if value is None:
                os.environ.pop(key, None)
            else:
                os.environ[key] = value

def size(path):
    return os.path.getsize(path) if os.path.exists(path) else 0

def store(text, ns, repo_dir, path, home, directory, log):
    os.makedirs(directory)
    assets_path = os.path.join(directory, "assets.yaml")
    with open(assets_path, "w", encoding="utf-8") as fh:
        fh.write(text)
    assets = core._read_assets(assets_path)
    before, err = size(log), io.StringIO()
    with environ(PATH=path, HOME=home), contextlib.redirect_stderr(err):
        rounds._store_imported_report(core, argparse.Namespace(**ns), assets, core._repo_aliases(assets),
                                      "o/r", repo_dir, "PR-1", True, os.path.join(directory, "ledger.jsonl"))
    made = sorted(name for name in os.listdir(directory) if name != "assets.yaml")
    return [err.getvalue(), made, size(log) > before]

def which(path, cwd):
    saved = os.getcwd()
    os.chdir(cwd)
    try:
        with environ(PATH=path):
            return shutil.which("swarmready")
    finally:
        os.chdir(saved)

OPS = {"store": store, "which": which}
`;

const ABSENT = [
  "",
  "preferences: {}\n",
  "preferences: x\n",
  "preferences:\n  evidence_store: null\n",
  "preferences:\n  evidence_store:\n",
];
const settings = (value: string) => `preferences:\n  evidence_store: ${value}\n`;
const OFF = [
  "{enabled: false}",
  '{enabled: false, command: "\'x", bogus: 1}',
  '{enabled: false, command: "caf\u00e9"}',
  "{enabled: false, timeout_seconds: 99}",
].map(settings);
const PRESENT = [
  "{enabled: true}",
  "{enabled: auto}",
  "{}",
  "{command: swarmready}",
  '{enabled: true, command: "swarmready put"}',
  "{enabled: true, command: absent}",
  '"off"',
  "[]",
  "{enabled: 0}",
  '{enabled: "false"}',
  '{command: "caf\u00e9"}',
  '{command: "\'x"}',
  "{repo: bad}",
].map(settings);
const PATHS = [
  bin,
  empty,
  `${empty}:${bin}`,
  `${first}:${bin}`,
  plain,
  dir,
  `${plain}:${bin}`,
  "",
  null,
];
const REPORTS = [REPORT, join(temp, "absent.md")];

/** `storeCouldAct`, or the reason it defers. */
function port(text: string, path: string | null): boolean | string {
  const load = parseAssets(text, "assets.yaml");
  assert.ok(load.ok, text);
  try {
    return storeCouldAct(load.assets, path ?? undefined);
  } catch (error) {
    if (error instanceof Defer) return error.message;
    throw error;
  }
}

void test("the store cannot act where the port says so: Python prints, creates and runs nothing", () => {
  const cases = [...ABSENT, ...OFF, ...PRESENT].flatMap((text) =>
    PATHS.flatMap((path) => REPORTS.map((report) => ({ text, path, report }))),
  );
  const dirs = cases.map((_, at) => join(temp, `case-${at}`));
  // The port runs first and only reads: no case directory exists until Python writes its assets.
  const got = cases.map(({ text, path }) => port(text, path));
  assert.ok(dirs.every((at) => !existsSync(at)));
  const want = python(
    body,
    cases.map(({ text, path, report }, at) => {
      const ns = { from_report: report, repo: null, repo_dir: work, run_id: "r1" };
      return ["store", text, ns, work, path, temp, dirs[at], LOG];
    }),
  );
  const tally = new Map<string, number>();
  for (const [at, answer] of want.entries()) {
    const [status, oracle] = answer as [string, [string, string[], boolean]];
    const { text, path } = cases[at] ?? { text: "", path: null };
    const label = JSON.stringify([cases[at], oracle]);
    assert.equal(status, "ok", label);
    const [stderr, made, ran] = oracle;
    const acted = stderr !== "" || made.length > 0 || ran;
    const group = ABSENT.includes(text) ? "absent" : OFF.includes(text) ? "off" : "present";
    const mine = got[at];
    if (mine === false) assert.deepEqual(oracle, ["", [], false], label);
    else if (typeof mine === "string") {
      assert.deepEqual([mine, group, path], ["shutil.which reads CS_PATH", "absent", null], label);
    } else if (group === "absent") assert.ok(acted, label);
    else assert.equal(group, "present", label);
    const key = `${group} ${typeof mine === "string" ? "deferred" : String(mine)} ${acted ? "acted" : "silent"}`;
    tally.set(key, (tally.get(key) ?? 0) + 1);
  }
  // The oracle reached each answer: the engine runs where Python is silent, absent settings act where
  // swarmready runs, and other settings defer both where Python acts and where it is silent.
  for (const seen of [
    "absent false silent",
    "off false silent",
    "absent true acted",
    "present true acted",
    "present true silent",
  ])
    assert.ok(tally.has(seen), `${seen}: ${JSON.stringify([...tally])}`);
  assert.ok([...tally.keys()].some((key) => key.startsWith("absent deferred")));
});

void test("shutil.which finds swarmready where Python's does, from either working directory", () => {
  const paths = [...PATHS, `:${empty}`, `${empty}:`].filter(
    (path): path is string => path !== null,
  );
  const lookups = [temp, bin].flatMap((cwd) => paths.map((path) => [path, cwd] as const));
  const want = python(
    body,
    lookups.map(([path, cwd]) => ["which", path, cwd]),
  );
  const saved = process.cwd();
  try {
    for (const [at, [path, cwd]] of lookups.entries()) {
      process.chdir(cwd);
      assert.deepEqual(["ok", pyWhich("swarmready", path) ?? null], want[at], `${cwd} ${path}`);
    }
  } finally {
    process.chdir(saved);
  }
});
