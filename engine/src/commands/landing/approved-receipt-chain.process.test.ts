// Merge-chain advisory ordering and same-event interruption tests (TC-10..TC-11).
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";

import { appendMergeChainChecked, type ChainState, type MergeChainPorts } from "./entry-p8b.ts";
import { hold, type Reminder } from "./entry.ts";
import { nodeLocks, nodeStateFiles, PyOSError, recheckLedger } from "./forge/entry.ts";

const ROOT = resolve(import.meta.dirname, "../../../..");
const NOW = { ms: Date.UTC(2026, 11, 24, 12, 30, 45), offsetMinutes: 0 };
const HEAD = "a".repeat(40);
const INITIAL = '{"event":"seed"}\n';
const statRev = (p: string) => {
  const s = statSync(p);
  return [s.ino, s.size, s.mtimeMs];
};
const pyEnv = (dir: string) => ({
  ...process.env,
  HOME: join(dir, "home"),
  CODEX_HOME: join(dir, "codex"),
  CLAUDE_CONFIG_DIR: join(dir, "claude"),
  AO_ENGINE: "python",
});

void test("TC-10: appendMergeChainChecked emits advisory chained merge reminders after lock release", () => {
  const events: string[] = [];
  const ledger: string[] = [];
  const ports: MergeChainPorts = {
    realpath: (p) => p,
    makedirs: () => void events.push("mkdir"),
    lock: (_lp, write) => {
      events.push("lock-enter");
      write();
      events.push("lock-exit");
    },
    recheck: () => assert.fail("unexpected recheck"),
    appendLedger: (_lp, entry) => {
      events.push("append");
      ledger.push(JSON.stringify(entry));
    },
    ledgerRevision: () => "rev-1",
  };
  const stop = appendMergeChainChecked(
    {
      a: {},
      ledgerPath: "/tmp/chain-tc10.jsonl",
      repo: "org/repo",
      ref: "github.com/org/repo#42",
      now: NOW,
      head: HEAD,
      attempt: null,
      chain: { merges: ["abc123", "def456"] },
      defer: (r: Reminder) => void events.push(`${r.prefix}${String(r.produce())}`),
    },
    ports,
  );
  assert.equal(stop, null);
  assert.equal(ledger.length, 1);
  assert.deepEqual(events, [
    "mkdir",
    "lock-enter",
    "append",
    "lock-exit",
    "advisory: chained merge abc123",
    "advisory: chained merge def456",
  ]);
});

void test("TC-11: real unwritable ledger and second-writer race match Python; mutated chain holds in TS", () => {
  const dir = mkdtempSync(join(tmpdir(), "ao-tc11-"));
  const fsFiles = nodeStateFiles(ROOT);
  try {
    // (a) Real directory/unwritable ledger path on independent Python and TS copies.
    const [pyLedger, tsLedger] = [
      join(dir, "py-copy/ledger.jsonl"),
      join(dir, "ts-copy/ledger.jsonl"),
    ];
    fsFiles.makedirs(pyLedger);
    fsFiles.makedirs(tsLedger);
    const pyDirOracle = String.raw`
import argparse, datetime, json, sys, types
sys.path.insert(0, "skills/agent-orchestration/scripts")
import orch
core = orch._review_outcome.args[0]
lb = orch._sibling_module("orch_landing_base")
class Gate:
    def __init__(self): self.calls, self.reminders = [], []
    def hold(self, reason, action=None, record=True): self.calls.append([reason, action]); return 3
    def defer_reminder(self, prod, prefix="advisory: "): self.reminders.append(prefix + str(prod(None)))
g = Gate()
pol = types.SimpleNamespace(ledger_path=sys.argv[1], repo="org/repo", ref="github.com/org/repo#42",
    now=datetime.datetime(2026, 12, 24, 12, 30, 45, tzinfo=datetime.timezone.utc))
rc = lb.append_merge_chain_checked(core, argparse.Namespace(), pol, g,
    types.SimpleNamespace(attempt=None), types.SimpleNamespace(chain={"merges": ["abc123"]}, head="a"*40))
print(json.dumps({"rc": rc, "hold": g.calls[-1] if g.calls else None, "reminders": g.reminders}))
`;
    const pyRes = spawnSync("python3", ["-c", pyDirOracle, pyLedger], {
      cwd: ROOT,
      encoding: "utf8",
      env: pyEnv(dir),
    });
    assert.equal(pyRes.status, 0, pyRes.stderr);
    const pyOut = JSON.parse(pyRes.stdout) as {
      rc: number;
      hold: [string, string];
      reminders: string[];
    };
    const tsReminders: string[] = [];
    const tsHeld = appendMergeChainChecked(
      {
        a: {},
        ledgerPath: tsLedger,
        repo: "org/repo",
        ref: "github.com/org/repo#42",
        now: NOW,
        head: HEAD,
        attempt: null,
        chain: { merges: ["abc123"] },
        defer: (r: Reminder) => void tsReminders.push(`${r.prefix}${String(r.produce())}`),
      },
      {
        realpath: (p) => fsFiles.realpath(p),
        makedirs: (d) => fsFiles.makedirs(d),
        lock: (_lp, w) => w(),
        recheck: () => assert.fail("unexpected recheck"),
        appendLedger: (lp) => {
          try {
            writeFileSync(lp, INITIAL);
          } catch (err) {
            throw new PyOSError(String(err));
          }
        },
        ledgerRevision: () => assert.fail("must not read revision"),
      },
    );
    assert.ok(tsHeld !== null);
    assert.deepEqual(
      { rc: tsHeld.rc, hold: [tsHeld.lastReason, tsHeld.action], reminders: tsReminders },
      {
        rc: pyOut.rc,
        hold: [pyOut.hold[0], pyOut.hold[1].replace(pyLedger, tsLedger)],
        reminders: pyOut.reminders,
      },
    );

    // (b) TS invariant: chain state mutated under lock to invalid shape holds with zero bytes changed.
    const mutLedger = join(dir, "mut.jsonl");
    writeFileSync(mutLedger, INITIAL);
    let mutated: ChainState | null = null;
    const heldMutated = appendMergeChainChecked(
      {
        a: {},
        ledgerPath: mutLedger,
        repo: "org/repo",
        ref: "github.com/org/repo#42",
        now: NOW,
        head: HEAD,
        attempt: null,
        chain: { merges: ["abc123"] },
        revalidatedChainState: () => mutated,
        defer: () => assert.fail("must not emit reminder on invalid chain"),
      },
      {
        realpath: (p) => p,
        makedirs: () => undefined,
        lock: (_lp, write) => {
          mutated = [{ merges: [99] }, HEAD, null];
          write();
        },
        recheck: () => assert.fail("unexpected recheck"),
        appendLedger: () => assert.fail("must not append outside valid state"),
        ledgerRevision: () => assert.fail("must not advance revision"),
      },
    );
    assert.ok(heldMutated !== null);
    assert.equal(heldMutated.rc, 3);
    assert.equal(heldMutated.lastReason, "merge-chain-ledger");
    assert.equal(readFileSync(mutLedger, "utf8"), INITIAL);

    // (c) Real second-writer race on independent Python and TS copies using real `recheckLedger`.
    const [pyRaceDir, tsRaceDir] = [join(dir, "py-race"), join(dir, "ts-race")];
    mkdirSync(pyRaceDir, { recursive: true });
    mkdirSync(tsRaceDir, { recursive: true });
    const [pyRaceLedger, tsRaceLedger] = [
      join(pyRaceDir, "ledger.jsonl"),
      join(tsRaceDir, "ledger.jsonl"),
    ];
    writeFileSync(pyRaceLedger, INITIAL);
    writeFileSync(tsRaceLedger, INITIAL);
    const tsInitRev = statRev(tsRaceLedger);
    appendFileSync(tsRaceLedger, '{"event":"second-writer"}\n');
    const pyRaceOracle = String.raw`
import argparse, datetime, json, sys, types
sys.path.insert(0, "skills/agent-orchestration/scripts")
import orch
core = orch._review_outcome.args[0]
lb = orch._sibling_module("orch_landing_base")
lp = sys.argv[1]
init_rev = lb.ledger_revision(core._ledger.backend(lp))
open(lp, "a", encoding="utf-8").write('{"event":"second-writer"}\n')
class Gate:
    def __init__(self): self.calls, self.reminders = [], []
    def hold(self, reason, action=None, record=True): self.calls.append([reason, action]); return 3
    def defer_reminder(self, prod, prefix="advisory: "): self.reminders.append(prefix + str(prod(None)))
g = Gate()
a = argparse.Namespace(_landing_evidence_revision=init_rev, _landing_invalidates=lambda _row: True,
    _revalidate_ledger_decision=lambda: g.hold("review-identity", "hold landing; identity drift"))
pol = types.SimpleNamespace(ledger_path=lp, repo="org/repo", ref="github.com/org/repo#42",
    now=datetime.datetime(2026, 12, 24, 12, 30, 45, tzinfo=datetime.timezone.utc))
rc = lb.append_merge_chain_checked(core, a, pol, g,
    types.SimpleNamespace(attempt=None), types.SimpleNamespace(chain={"merges": ["abc123"]}, head="a"*40))
print(json.dumps({"rc": rc, "hold": g.calls[-1] if g.calls else None, "reminders": g.reminders, "content": open(lp, encoding="utf-8").read()}))
`;
    const pyRace = spawnSync("python3", ["-c", pyRaceOracle, pyRaceLedger], {
      cwd: ROOT,
      encoding: "utf8",
      env: pyEnv(dir),
    });
    assert.equal(pyRace.status, 0, pyRace.stderr);
    const pyRaceOut = JSON.parse(pyRace.stdout) as {
      rc: number;
      hold: [string, string];
      reminders: string[];
      content: string;
    };
    const locks = nodeLocks({ sleep: () => undefined });
    const tsRaceReminders: string[] = [];
    let tsRevChecks = 0;
    const aRace: Record<string, unknown> = {
      _landing_evidence_revision: tsInitRev,
      _revalidate_ledger_decision: () => hold("review-identity", "hold landing; identity drift"),
    };
    const tsRaceHeld = appendMergeChainChecked(
      {
        a: aRace,
        ledgerPath: tsRaceLedger,
        repo: "org/repo",
        ref: "github.com/org/repo#42",
        now: NOW,
        head: HEAD,
        attempt: null,
        chain: { merges: ["abc123"] },
        defer: (r: Reminder) => void tsRaceReminders.push(`${r.prefix}${String(r.produce())}`),
      },
      {
        realpath: (p) => fsFiles.realpath(p),
        makedirs: (d) => fsFiles.makedirs(d),
        lock: () => assert.fail("must not take direct lock when revision already recorded"),
        recheck: (lp, dl, onStable) =>
          recheckLedger(
            aRace,
            {
              lock: (_d, w) => locks.lock(`${lp}.reviews.lock.sqlite`, w),
              revision: () => ((tsRevChecks += 1), statRev(lp)),
              reloadUnlocked: () => statRev(lp),
              refreshLocked: () => undefined,
            },
            dl ?? undefined,
            onStable,
          ),
        appendLedger: () => assert.fail("must not append when second writer changed ledger"),
        ledgerRevision: () => statRev(tsRaceLedger),
      },
    );
    assert.equal(tsRevChecks, 1);
    assert.ok(tsRaceHeld !== null);
    assert.deepEqual(
      {
        rc: tsRaceHeld.rc,
        hold: [tsRaceHeld.lastReason, tsRaceHeld.action],
        reminders: tsRaceReminders,
        content: readFileSync(tsRaceLedger, "utf8"),
      },
      pyRaceOut,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
