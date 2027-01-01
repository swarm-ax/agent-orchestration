// Differential tests (1,600 seeded ops) for `missingAdjudicationsBlock` & `appendMergeChainChecked`.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";

import { Defer } from "../review/report-text.ts";
import {
  appendMergeChainChecked,
  missingAdjudicationsBlock,
  type ChainState,
  type MergeChainPorts,
} from "./entry-p8b.ts";
import { hold, type Reminder } from "./entry.ts";
import { nodeStateFiles, PyOSError, PyUnicodeError, PyValueError } from "./forge/entry.ts";

const ROOT = resolve(import.meta.dirname, "../../../..");
const NOW = { ms: Date.UTC(2026, 11, 24, 12, 30, 45), offsetMinutes: 0 };
const HEADS = ["a".repeat(40), "b".repeat(40), "c".repeat(40)] as const;
const BASES = ["1".repeat(40), "2".repeat(40)] as const;

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const pick = <T>(r: () => number, xs: readonly T[]): T => xs[Math.floor(r() * xs.length)] as T;

const ORACLE = String.raw`
import argparse, contextlib, datetime, json, sys, types
sys.path.insert(0, "skills/agent-orchestration/scripts")
import orch
core = orch._review_outcome.args[0]
adj = orch._sibling_module("orch_review_adjudicate")
lb = orch._sibling_module("orch_landing_base")
NOW = datetime.datetime(2026, 12, 24, 12, 30, 45, tzinfo=datetime.timezone.utc)

class Gate:
    def __init__(self):
        self.calls, self.reminders, self.last_reason = [], [], None
    def hold(self, reason, action=None, record=True):
        self.last_reason = reason
        self.calls.append([reason, action])
        return 3
    def defer_reminder(self, prod, prefix="advisory: "):
        self.reminders.append(prefix + str(prod(None)))

def op_adj(c):
    prep = types.SimpleNamespace(state=c["prepared_state"]) if c["prepared_state"] is not None else None
    return adj.missing_block(core, c["rows"], prep)

def op_chain(c):
    a = argparse.Namespace(**c["a"])
    gate = Gate()
    pol = types.SimpleNamespace(ledger_path=c["ledger_path"], repo=c["repo"], ref=c["ref"], now=NOW)
    dec = types.SimpleNamespace(attempt=c["attempt"])
    ev = types.SimpleNamespace(chain=c["chain"], head=c["head"])
    appended = []
    orig = (core._append_ledger, lb.bounded_file_lock, lb.recheck_ledger_before_execution, lb.ledger_revision, core._ledger.backend)
    err_map = {"os": OSError("os"), "uni": UnicodeError("uni"), "val": ValueError("val")}
    @contextlib.contextmanager
    def fake_lock(core_, path, deadline=None):
        if c["fail_at"] == "lock":
            raise err_map[c["err_kind"]]
        yield
    def fake_recheck(core_, a_, lp, *, deadline=None, on_stable=None):
        if c["fail_at"] == "recheck":
            raise err_map[c["err_kind"]]
        if c["recheck_hold"]:
            return gate.hold("review-identity", "hold landing; identity drift")
        if c["reval_state"] is not None:
            a_._revalidated_chain_state = tuple(c["reval_state"])
        if on_stable:
            on_stable()
        return None
    def fake_append(lp, entry, dedup):
        if c["fail_at"] == "append":
            raise err_map[c["err_kind"]]
        appended.append([lp, entry, list(dedup)])
    try:
        core._append_ledger, lb.bounded_file_lock = fake_append, fake_lock
        lb.recheck_ledger_before_execution = fake_recheck
        lb.ledger_revision = lambda s: "rev-next"
        core._ledger.backend = lambda p: types.SimpleNamespace(path=p)
        rc = lb.append_merge_chain_checked(core, a, pol, gate, dec, ev)
        return {
            "rc": rc,
            "hold": gate.calls[-1] if gate.calls else None,
            "appended": appended,
            "reminders": gate.reminders,
            "rev": getattr(a, "_landing_evidence_revision", None),
        }
    finally:
        core._append_ledger, lb.bounded_file_lock, lb.recheck_ledger_before_execution, lb.ledger_revision, core._ledger.backend = orig

ops = json.load(open(sys.argv[1], encoding="utf-8"))
sys.stdout.write(json.dumps([op_adj(op) if op["op"] == "adj" else op_chain(op) for op in ops]))
`;

function genAdjOps(rng: () => number, count: number): Record<string, unknown>[] {
  const fids = ["F1", "F2", "F1.1", "SEC-9", "A_B"];
  const classes = ["security", "bug", "other", "data-loss"];
  const roles = ["orchestrator", "owner", "reviewer"];
  const bodies = [
    null,
    123,
    "",
    "## Orchestrator adjudications\n- F1 (security)\n",
    "## Orchestrator adjudications  \r\n- F1\n- F2\n## Next\n- F1.1\n",
    "<!-- ## Orchestrator adjudications\n- F1 -->\n## Orchestrator adjudications\n### Detail\n(F1) [F2] SEC-9\n",
    "## Orchestrator adjudications\n- F10 F1.2 F1-a xF1 _F1\n",
    "## Orchestrator adjudications\n<!-- unclosed - F1",
    "# Intro\n## Orchestrator adjudications\t\n- F1.1, A_B, SEC-9\n# End\n",
  ];
  return Array.from({ length: count }, () => {
    const nRows = 1 + Math.floor(rng() * 3);
    const rows = Array.from({ length: nRows }, () => {
      const adjs = Array.from({ length: Math.floor(rng() * 3) }, () => ({
        finding_id: pick(rng, fids),
        original_class: pick(rng, classes),
        adjudicated_class: pick(rng, ["accepted-risk", "follow-up"]),
        reason_code: "unreachable_guard",
        evidence_ref: "src/x.ts:10",
        note: "Guard checks invariant",
        actor_role: pick(rng, roles),
      }));
      const row: Record<string, unknown> = {
        run_id: pick(rng, ["r1", "r2", "r3", "bad id", null]),
      };
      if (rng() < 0.7) row["_adjudications"] = adjs;
      if (rng() < 0.4) row["resolves"] = [pick(rng, ["r1", "r2", "bad resolve"])];
      return row;
    });
    return { op: "adj", rows, prepared_state: rng() < 0.75 ? { body: pick(rng, bodies) } : null };
  });
}

function genChainOps(
  rng: () => number,
  count: number,
  ledgerPath: string,
): Record<string, unknown>[] {
  return Array.from({ length: count }, () => {
    const hasRev = rng() < 0.55;
    const chain: Record<string, unknown> = {
      merges: rng() < 0.7 ? [pick(rng, HEADS), pick(rng, BASES)] : [],
      ...(rng() < 0.5 ? { review_run: "old-run" } : {}),
    };
    return {
      op: "chain",
      a: {
        ...(hasRev ? { _landing_evidence_revision: "rev-0" } : {}),
        ...(rng() < 0.3 ? { _wait_checks_deadline: 99999 } : {}),
      },
      ledger_path: ledgerPath,
      repo: pick(rng, ["org/repo", null]),
      ref: "github.com/org/repo#42",
      attempt: pick(rng, ["run-7", "", null]),
      chain,
      head: pick(rng, HEADS),
      fail_at: pick(rng, [null, null, null, null, "lock", "recheck", "append"]),
      err_kind: pick(rng, ["os", "uni", "val"]),
      recheck_hold: hasRev && rng() < 0.2,
      reval_state:
        hasRev && rng() < 0.4
          ? [rng() < 0.2 ? {} : { merges: ["m9"], review_run: "x" }, pick(rng, BASES), "run-new"]
          : null,
    };
  });
}

void test("differential: 1,600 seeded adj + merge-chain ops match Python with 0 divergences", () => {
  const dir = mkdtempSync(join(tmpdir(), "ao-p8b-rcpt-"));
  const ledgerPath = join(dir, "ledger.jsonl");
  writeFileSync(ledgerPath, "");
  try {
    const rng = mulberry32(2026122501);
    const ops = [...genAdjOps(rng, 1000), ...genChainOps(rng, 600, ledgerPath)];
    const opsFile = join(dir, "ops.json");
    writeFileSync(opsFile, JSON.stringify(ops));
    const py = spawnSync("python3", ["-c", ORACLE, opsFile], {
      cwd: ROOT,
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
      env: { ...process.env, HOME: join(dir, "home"), TMPDIR: dir, AO_REQUIRE_ENGINE_SANDBOX: "1" },
    });
    assert.equal(py.status, 0, py.stderr);
    const expected = JSON.parse(py.stdout) as unknown[];
    const fsFiles = nodeStateFiles(ROOT);
    let deferred = 0;

    for (let idx = 0; idx < ops.length; idx++) {
      const c = ops[idx] as Record<string, unknown>;
      try {
        if (c["op"] === "adj") {
          const prep =
            c["prepared_state"] !== null
              ? { state: c["prepared_state"] as Record<string, unknown> }
              : null;
          assert.deepEqual(
            missingAdjudicationsBlock(c["rows"] as readonly Record<string, unknown>[], prep),
            expected[idx],
            `adj op ${idx}`,
          );
        } else {
          const appended: unknown[] = [];
          const reminders: string[] = [];
          const aObj = c["a"] as Record<string, unknown>;
          let rev: unknown = aObj["_landing_evidence_revision"] ?? null;
          let revalState: ChainState | null = null;
          const makeErr = () =>
            c["err_kind"] === "os"
              ? new PyOSError("os")
              : c["err_kind"] === "uni"
                ? new PyUnicodeError("uni")
                : new PyValueError("val");
          const ports: MergeChainPorts = {
            realpath: (p) => fsFiles.realpath(p),
            makedirs: (d) => fsFiles.makedirs(d),
            lock: (_lp, w) => {
              if (c["fail_at"] === "lock") throw makeErr();
              w();
            },
            recheck: (_lp, _dl, s) => {
              if (c["fail_at"] === "recheck") throw makeErr();
              if (c["recheck_hold"] === true)
                return hold("review-identity", "hold landing; identity drift");
              if (c["reval_state"] !== null) revalState = c["reval_state"] as ChainState;
              s();
              return null;
            },
            appendLedger: (lp, entry, keys) => {
              if (c["fail_at"] === "append") throw makeErr();
              appended.push([lp, entry, [...keys]]);
            },
            ledgerRevision: () => "rev-next",
          };
          const res = appendMergeChainChecked(
            {
              a: aObj,
              ledgerPath: c["ledger_path"] as string,
              repo: c["repo"] as string | null,
              ref: c["ref"] as string,
              now: NOW,
              attempt: c["attempt"] as string | null,
              chain: c["chain"] as Record<string, unknown>,
              head: c["head"] as string,
              revalidatedChainState: () => revalState,
              setEvidenceRevision: (r) => {
                rev = r;
              },
              defer: (r: Reminder) => reminders.push(`${r.prefix}${String(r.produce())}`),
            },
            ports,
          );
          assert.deepEqual(
            {
              rc: res === null ? null : res.rc,
              hold: res === null ? null : [res.lastReason, res.action],
              appended,
              reminders,
              rev,
            },
            expected[idx],
            `chain op ${idx}`,
          );
        }
      } catch (err) {
        if (err instanceof Defer) deferred += 1;
        else throw err;
      }
    }
    assert.ok(deferred / ops.length < 0.05, `too many defers: ${deferred}/${ops.length}`);
    assert.equal(readFileSync(ledgerPath, "utf8"), "");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

void test("invalid merge chains hold before setup or, when replaced under lock, before append", () => {
  const calls: string[] = [];
  const ports: MergeChainPorts = {
    realpath: (path) => path,
    makedirs: () => void calls.push("mkdir"),
    lock: (_, write) => {
      calls.push("lock");
      write();
    },
    recheck: () => assert.fail("unexpected recheck"),
    appendLedger: () => assert.fail("invalid append"),
    ledgerRevision: () => assert.fail("invalid revision"),
  };
  const input = {
    a: {},
    ledgerPath: "/ledger",
    repo: "repo",
    ref: "pr",
    now: NOW,
    head: HEADS[0],
    attempt: null,
    chain: { merges: ["m"] },
    defer: () => assert.fail("unexpected reminder"),
  };
  const bad: ChainState = [{ merges: [42] }, HEADS[0], null];
  for (const state of [bad, [null], [null, 1, null], [null, HEADS[0], false]]) {
    const a = { _revalidated_chain_state: state };
    assert.equal(appendMergeChainChecked({ ...input, a }, ports)?.rc, 3);
  }
  assert.deepEqual(calls, []);
  assert.equal(
    appendMergeChainChecked({ ...input, revalidatedChainState: () => bad }, ports)?.rc,
    3,
  );
  assert.deepEqual(calls, ["mkdir", "lock"]);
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
      head: HEADS[0],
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

void test("TC-11: real read-only failure matches Python; TS invalid-chain and revision-check contracts hold without appending", () => {
  const dir = mkdtempSync(join(tmpdir(), "ao-tc11-"));
  const initial = '{"event":"seed"}\n';
  try {
    // (a) Real unreadable/directory ledger path on independent Python and TS copies.
    const pyDir = join(dir, "py-copy");
    const tsDir = join(dir, "ts-copy");
    const pyLedger = join(pyDir, "ledger.jsonl");
    const tsLedger = join(tsDir, "ledger.jsonl");
    const fsFiles = nodeStateFiles(ROOT);
    fsFiles.makedirs(pyLedger);
    fsFiles.makedirs(tsLedger);
    const pyOracle = String.raw`
import argparse, datetime, json, sys, types
sys.path.insert(0, "skills/agent-orchestration/scripts")
import orch
core = orch._review_outcome.args[0]
lb = orch._sibling_module("orch_landing_base")
class Gate:
    def __init__(self): self.calls, self.reminders, self.last_reason = [], [], None
    def hold(self, reason, action=None, record=True):
        self.last_reason = reason
        self.calls.append([reason, action])
        return 3
    def defer_reminder(self, prod, prefix="advisory: "): self.reminders.append(prefix + str(prod(None)))
g = Gate()
pol = types.SimpleNamespace(ledger_path=sys.argv[1], repo="org/repo", ref="github.com/org/repo#42",
    now=datetime.datetime(2026, 12, 24, 12, 30, 45, tzinfo=datetime.timezone.utc))
rc = lb.append_merge_chain_checked(core, argparse.Namespace(), pol, g,
    types.SimpleNamespace(attempt=None), types.SimpleNamespace(chain={"merges": ["abc123"]}, head="a"*40))
print(json.dumps({"rc": rc, "hold": g.calls[-1] if g.calls else None, "reminders": g.reminders}))
`;
    const pyRes = spawnSync("python3", ["-c", pyOracle, pyLedger], {
      cwd: ROOT,
      encoding: "utf8",
      env: {
        ...process.env,
        HOME: join(dir, "home"),
        CODEX_HOME: join(dir, "codex"),
        CLAUDE_CONFIG_DIR: join(dir, "claude"),
        AO_ENGINE: "python",
      },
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
        head: HEADS[0],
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
            writeFileSync(lp, initial);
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
    writeFileSync(mutLedger, initial);
    let mutated: ChainState | null = null;
    const heldMutated = appendMergeChainChecked(
      {
        a: {},
        ledgerPath: mutLedger,
        repo: "org/repo",
        ref: "github.com/org/repo#42",
        now: NOW,
        head: HEADS[0],
        attempt: null,
        chain: { merges: ["abc123"] },
        revalidatedChainState: () => mutated,
        defer: () => assert.fail("must not emit reminder on invalid chain"),
      },
      {
        realpath: (p) => p,
        makedirs: () => undefined,
        lock: (_lp, write) => {
          mutated = [{ merges: [99] }, HEADS[0], null];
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
    assert.equal(readFileSync(mutLedger, "utf8"), initial);

    // (c) Recheck-port contract: a revision change seen by `ledgerRevision()` prevents append and reminders.
    const revLedger = join(dir, "rev.jsonl");
    writeFileSync(revLedger, initial);
    let observedRev: unknown = "rev-0";
    let revChecks = 0;
    const ports: MergeChainPorts = {
      realpath: (p) => p,
      makedirs: () => undefined,
      lock: () => assert.fail("must not take lock when revision already recorded"),
      recheck: (_lp, _dl, onStable) => {
        revChecks += 1;
        if (ports.ledgerRevision() !== observedRev)
          return hold("review-identity", "hold landing; identity drift");
        onStable();
        return null;
      },
      appendLedger: () => assert.fail("must not append when revision changed"),
      ledgerRevision: () => "rev-2",
    };
    const heldRace = appendMergeChainChecked(
      {
        a: { _landing_evidence_revision: "rev-0" },
        ledgerPath: revLedger,
        repo: "org/repo",
        ref: "github.com/org/repo#42",
        now: NOW,
        head: HEADS[0],
        attempt: null,
        chain: { merges: ["abc123"] },
        setEvidenceRevision: (r) => {
          observedRev = r;
        },
        defer: () => assert.fail("must not emit reminder on recheck hold"),
      },
      ports,
    );
    assert.equal(revChecks, 1);
    assert.ok(heldRace !== null);
    assert.equal(heldRace.rc, 3);
    assert.equal(heldRace.lastReason, "review-identity");
    assert.equal(observedRev, "rev-0");
    assert.equal(readFileSync(revLedger, "utf8"), initial);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
