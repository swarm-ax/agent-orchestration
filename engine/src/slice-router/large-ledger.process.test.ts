// The read forms over a ledger larger than a real host's smallest: archives and an active file of
// more than 32 MiB together, generated here and never committed. Each must be answered by the
// engine exactly as Python answers it (#618, L2a).

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  closeSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  truncateSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import test, { after } from "node:test";

import { PROCESS_HANG_TIMEOUT_MS } from "../../tooling/process-timeout.fixture.ts";
import { runLedgerCommand } from "../commands-ledger/entry.ts";
import { runLedgerMutation } from "../commands/ledger/entry.ts";

const SEGMENT = 2 * 1024 * 1024;
const PAD = "plain words for a title, café. ".repeat(6);

/** The rows of one item: a selection, its usage samples, a gate hold and its end, its completion. */
function itemRows(at: number): string[] {
  const ts = `2026-01-0${(at % 2) + 1}T0${at % 9}:00:00+00:00`;
  const ref = `item-${at % 4000}`;
  const base = { ts, repo: at % 7 === 0 ? "nursery" : "orchard", ref };
  const who = { role: at % 3 === 0 ? "reviewer" : "implementer", provider: "openai" };
  const run = { ...base, ...who, model: "gpt-x", effort: "high", note: PAD };
  return [
    { ...run, event: "select", complexity: "standard", risk: "low", surface: "subagent" },
    ...Array.from({ length: 4 }, (_, n) => ({
      ...run,
      event: "usage",
      run_key: `run-${at}-${n}`,
      input_tokens: at,
      output_tokens: n,
    })),
    { ts, event: "gate", gate: "review-missing", ref: `orchard/${ref}`, reason: "hold" },
    {
      ts,
      event: "gate",
      gate: "review-missing",
      ref: `orchard/${ref}`,
      reason: "resolved-changed",
    },
    ...(at % 50 === 0 ? [] : [{ ...run, event: "complete", outcome: "ok", findings: at % 4 }]),
  ].map((row) => JSON.stringify(row) + "\n");
}

/** Writes at least `target` bytes beside `ledger`, in 2 MiB segments; returns the bytes written. */
function writeLargeLedger(ledger: string, target: number): number {
  let total = 0;
  let segment = 1;
  let text = JSON.stringify({
    ts: "2026-01-01T00:00:00+00:00",
    event: "select",
    repo: "orchard",
    ref: "first-item",
    role: "implementer",
    complexity: "standard",
    risk: "low",
    provider: "openai",
    model: "gpt-x",
    effort: "high",
  });
  text += "\n";
  const write = (path: string): void => {
    const fd = openSync(path, "w", 0o600);
    total += writeSync(fd, text);
    closeSync(fd);
    text = "";
  };
  for (let at = 0; total + text.length < target; at++) {
    text += itemRows(at).join("");
    if (text.length >= SEGMENT) write(`${ledger}.archive-${String(segment++).padStart(16, "0")}`);
  }
  write(ledger);
  return total;
}

const orch = new URL("../../../skills/agent-orchestration/scripts/orch.py", import.meta.url)
  .pathname;
const box = realpathSync(mkdtempSync(join(tmpdir(), "large-ledger-")));
after(() => rmSync(box, { recursive: true, force: true }));

const home = join(box, "home");
const work = join(box, "work");
mkdirSync(home);
mkdirSync(work);
const assetsPath = join(home, "assets.yaml");
const ledger = join(home, "ledger.jsonl");
writeFileSync(assetsPath, "providers: []\n");
const env = {
  PATH: process.env.PATH ?? "",
  HOME: home,
  AGENT_ORCHESTRATION_ASSETS: assetsPath,
  AO_HOST_ID: "host",
  LANG: "C.UTF-8",
  PYTHONDONTWRITEBYTECODE: "1",
  _AO_HANDED_OFF: "1",
};
const bytes = writeLargeLedger(ledger, 34 * 1024 * 1024);

const python = (command: string, args: readonly string[]) =>
  spawnSync("python3", ["-I", orch, command, ...args], {
    cwd: work,
    env,
    encoding: "utf8",
    timeout: PROCESS_HANG_TIMEOUT_MS,
    maxBuffer: 64 * 1024 * 1024,
  });

const NOW = "2026-01-02T12:00:00+00:00";
const forms: [string, ...string[]][] = [
  ["history"],
  ["history", "--full"],
  ["history", "--ref", "item-7"],
  ["history", "--last", "5"],
  ["history", "--role", "implementer"],
  ["history", "--gates"],
  ["history", "--gates", "--repo", "orchard", "--since", "2026-01-01T00:00:00+00:00"],
  ["ledger-check", "--now", NOW],
  ["ledger-check", "--full", "--now", NOW],
];

void test("the fixture is over the old 32 MiB cap", () => assert.ok(bytes > 32 * 1024 * 1024));

for (const [command, ...args] of forms)
  void test(`a large ledger: ${command} ${args.join(" ")}`, () => {
    // Python goes first: its audit creates the writers' lock the engine's needs.
    const expected = python(command, args);
    const size = statSync(ledger).size;
    const actual = runLedgerCommand(command, args, { cwd: work, assetsPath, env });
    assert.ok(actual.status === "handled", JSON.stringify(actual));
    assert.deepEqual(
      [actual.exitCode, actual.stdout, actual.stderr],
      [expected.status, expected.stdout, expected.stderr],
    );
    assert.equal(statSync(ledger).size, size);
  });

void test("a complete reads its select back from the oldest archive", () => {
  const args = ["--event", "complete", "--ref", "first-item", "--repo", "orchard"].concat([
    "--outcome",
    "ok",
    "--findings",
    "0",
    "--now",
    NOW,
  ]);
  const size = statSync(ledger).size;
  const last = (): Record<string, unknown> =>
    JSON.parse(readFileSync(ledger, "utf8").trimEnd().split("\n").at(-1) ?? "") as Record<
      string,
      unknown
    >;
  const expected = python("log", args);
  assert.equal(expected.status, 0, expected.stderr);
  const oracle = last();
  truncateSync(ledger, size);
  const actual = runLedgerMutation("log", args, {
    cwd: work,
    assetsPath,
    env,
    skillVersion: typeof oracle.skill_version === "string" ? oracle.skill_version : "",
  });
  assert.ok(actual.status === "handled", JSON.stringify(actual));
  assert.equal(actual.stdout, expected.stdout);
  // Each writer draws its own idempotency key.
  assert.deepEqual({ ...last(), idempotency_key: "" }, { ...oracle, idempotency_key: "" });
});
