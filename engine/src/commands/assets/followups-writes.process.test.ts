// Red->Green differential tests for Row A5 followups-1 real-host write blockers (#618).
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { runFollowups } from "./entry.ts";

const REPO_ROOT = new URL("../../../../", import.meta.url).pathname;
const ORCH_PY = join(REPO_ROOT, "skills/agent-orchestration/scripts/orch.py");
const NOW = "2026-12-25T10:20:30+00:00";

const BASE = [
  "version: 1",
  "updated: 2026-12-01T00:00:00+00:00",
  "providers:",
  "  - id: codex",
  "    status: ok",
  "followups:",
  "  - kind: ui-review",
  "    ref: task-active",
  "    needs: ui-ux-review",
  "    recorded_at: 2026-12-24T00:00:00+00:00",
  "  - kind: resume",
  "    ref: task-old",
  "    needs: any",
  "    on_recovery: true",
  "    recorded_at: 2026-12-01T00:00:00+00:00",
  "",
].join("\n");

const AMBIGUOUS = [
  "version: 1",
  "updated: 2026-12-01T00:00:00+00:00",
  "providers:",
  "  - id: codex",
  "    status: ok",
  "followups:",
  "  - kind: ui-review",
  "    ref: dup-ref",
  "    needs: ui-ux-review",
  "    thread: t-one",
  "    recorded_at: 2026-12-20T00:00:00+00:00",
  "  - kind: preferred-review",
  "    ref: dup-ref",
  "    needs: code-review",
  "    thread: t-two",
  "    recorded_at: 2026-12-21T00:00:00+00:00",
  "",
].join("\n");

const IDENTICAL = [
  "version: 1",
  "updated: 2026-12-01T00:00:00+00:00",
  "providers:",
  "  - id: codex",
  "    status: ok",
  "followups:",
  "  - kind: ui-review",
  "    ref: same-ref",
  "    needs: ui-ux-review",
  "    recorded_at: 2026-12-20T00:00:00+00:00",
  "  - kind: ui-review",
  "    ref: same-ref",
  "    needs: ui-ux-review",
  "    recorded_at: 2026-12-20T00:00:00+00:00",
  "",
].join("\n");

function sandbox(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), "a5-fu1-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}
const readOpt = (p: string) => (existsSync(p) ? readFileSync(p, "utf8") : undefined);
const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");
const fuDigest = (fields: Record<string, unknown>) =>
  sha256(
    JSON.stringify({
      after: fields.after ?? null,
      fail_on_low: fields.fail_on_low ?? null,
      kind: fields.kind ?? null,
      needs: fields.needs ?? null,
      on_recovery: fields.on_recovery ?? null,
      ref: fields.ref ?? null,
    }),
  );

function normLedger(text: string | undefined): unknown[] | undefined {
  if (text === undefined) return undefined;
  return text
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const row = JSON.parse(line) as Record<string, unknown>;
      delete row.idempotency_key;
      delete row.host_id;
      return row;
    });
}

function runPy(home: string, args: string[], extraEnv?: NodeJS.ProcessEnv) {
  const p = spawnSync("python3", [ORCH_PY, ...args], {
    encoding: "utf8",
    env: {
      PATH: process.env.PATH,
      HOME: home,
      TMPDIR: home,
      AGENT_ORCHESTRATION_ENGINE: "python",
      NO_COLOR: "1",
      ...extraEnv,
    },
  });
  return { status: p.status ?? -1, stdout: p.stdout, stderr: p.stderr };
}

function diff(
  t: TestContext,
  seed: string | undefined,
  mkArgs: (a: string, l: string, dir: string) => string[],
  opts?: {
    setup?: (dir: string, ledger: string) => void;
    env?: NodeJS.ProcessEnv;
    ledgerName?: string;
    checkLedger?: boolean;
  },
) {
  const pyHome = sandbox(t);
  const enHome = sandbox(t);
  const lName = opts?.ledgerName ?? "ledger.jsonl";
  const [pyA, enA] = [join(pyHome, "assets.yaml"), join(enHome, "assets.yaml")];
  const [pyL, enL] = [join(pyHome, lName), join(enHome, lName)];
  if (seed !== undefined) {
    writeFileSync(pyA, seed, { mode: 0o600 });
    writeFileSync(enA, seed, { mode: 0o600 });
  }
  opts?.setup?.(pyHome, pyL);
  opts?.setup?.(enHome, enL);
  const py = runPy(pyHome, mkArgs(pyA, pyL, pyHome), opts?.env);
  const en = runFollowups(mkArgs(enA, enL, enHome), {
    home: enHome,
    env: { HOME: enHome, ...opts?.env },
  });
  assert.equal(en.status, "handled", `expected handled, got ${JSON.stringify(en)}`);
  assert.equal(en.exitCode, py.status, `exit mismatch\npy: ${py.stdout}\nen: ${en.stdout}`);
  assert.equal(en.stderr, py.stderr, "stderr mismatch");
  assert.equal(
    en.stdout.replaceAll(enHome, "<HOME>"),
    py.stdout.replaceAll(pyHome, "<HOME>"),
    "stdout mismatch",
  );
  assert.equal(readOpt(enA), readOpt(pyA), "assets.yaml mismatch");
  assert.equal(readOpt(`${enL}.gates.json`), readOpt(`${pyL}.gates.json`), "gates.json mismatch");
  if (opts?.checkLedger) {
    assert.deepEqual(normLedger(readOpt(enL)), normLedger(readOpt(pyL)), "ledger.jsonl mismatch");
  }
  return { py, en };
}

function gateFile(followups: string[], gate = "review-round", ref = "repo/#12"): string {
  const key = `${gate}:${ref}`;
  return (
    JSON.stringify({
      [key]: {
        gate,
        ref,
        reason: "review-followup-ready",
        inputs: "abc",
        grants: {},
        retry_after: null,
        followups,
      },
    }) + "\n"
  );
}

const dActive = fuDigest({ kind: "ui-review", ref: "task-active", needs: "ui-ux-review" });
const dOther = fuDigest({ kind: "resume", ref: "task-old", needs: "any", on_recovery: true });

await test("done with gates.json clears gate and appends resolved-followups-done", (t) => {
  diff(t, BASE, (a, l) => ["followups", "--done", "task-active", "--assets", a, "--ledger", l, "--now", NOW], {
    setup: (_, l) => writeFileSync(`${l}.gates.json`, gateFile([dActive]), { mode: 0o600 }),
    checkLedger: true,
  });
});

await test("done with gates.json decrements remaining followups without appending ledger", (t) => {
  diff(t, BASE, (a, l) => ["followups", "--done", "task-active", "--assets", a, "--ledger", l, "--now", NOW], {
    setup: (_, l) => writeFileSync(`${l}.gates.json`, gateFile([dActive, dOther]), { mode: 0o600 }),
    checkLedger: true,
  });
});

await test("done with unrelated or corrupt gates.json matches Python", (t) => {
  diff(t, BASE, (a, l) => ["followups", "--done", "task-active", "--assets", a, "--ledger", l, "--now", NOW], {
    setup: (_, l) => writeFileSync(`${l}.gates.json`, gateFile([dOther]), { mode: 0o600 }),
    checkLedger: true,
  });
  diff(t, BASE, (a, l) => ["followups", "--done", "task-active", "--assets", a, "--ledger", l, "--now", NOW], {
    setup: (_, l) => writeFileSync(`${l}.gates.json`, "not-json\n", { mode: 0o600 }),
    checkLedger: true,
  });
});

await test("done with symlinked ledger and gates.json matches Python", (t) => {
  const pyHome = sandbox(t);
  const enHome = sandbox(t);
  for (const h of [pyHome, enHome]) {
    writeFileSync(join(h, "assets.yaml"), BASE, { mode: 0o600 });
    const real = join(h, "real.jsonl");
    writeFileSync(real, "", { mode: 0o600 });
    writeFileSync(`${real}.gates.json`, gateFile([dActive]), { mode: 0o600 });
    symlinkSync(real, join(h, "link.jsonl"));
  }
  const py = runPy(pyHome, ["followups", "--done", "task-active", "--assets", join(pyHome, "assets.yaml"), "--ledger", join(pyHome, "link.jsonl"), "--now", NOW]);
  const en = runFollowups(["followups", "--done", "task-active", "--assets", join(enHome, "assets.yaml"), "--ledger", join(enHome, "link.jsonl"), "--now", NOW], { home: enHome, env: { HOME: enHome } });
  assert.equal(en.status, "handled", JSON.stringify(en));
  assert.equal(en.exitCode, py.status);
  assert.equal(en.stdout.replaceAll(enHome, "<HOME>"), py.stdout.replaceAll(pyHome, "<HOME>"));
  assert.equal(readOpt(join(enHome, "real.jsonl.gates.json")), readOpt(join(pyHome, "real.jsonl.gates.json")));
  assert.deepEqual(normLedger(readOpt(join(enHome, "real.jsonl"))), normLedger(readOpt(join(pyHome, "real.jsonl"))));
});

await test("done on ambiguous ref prints choices then --entry clears selected followup", (t) => {
  const { py } = diff(t, AMBIGUOUS, (a, l) => ["followups", "--done", "dup-ref", "--assets", a, "--ledger", l, "--now", NOW]);
  const token = /--entry ([0-9a-f]{16}(?:-\d+-of-\d+)?)/u.exec(py.stdout)?.[1];
  assert.ok(token, `expected --entry token in:\n${py.stdout}`);
  diff(t, AMBIGUOUS, (a, l) => ["followups", "--done", "dup-ref", "--entry", token, "--assets", a, "--ledger", l, "--now", NOW]);
  diff(t, AMBIGUOUS, (a, l) => ["followups", "--done", "dup-ref", "--entry", "deadbeefdeadbeef", "--assets", a, "--ledger", l, "--now", NOW]);
  diff(t, AMBIGUOUS, (a, l) => ["followups", "--done", "missing", "--entry", token, "--assets", a, "--ledger", l, "--now", NOW]);
});

await test("done on identical duplicate followups disambiguates with -1-of-2 / -2-of-2", (t) => {
  const { py } = diff(t, IDENTICAL, (a, l) => ["followups", "--done", "same-ref", "--assets", a, "--ledger", l, "--now", NOW]);
  assert.match(py.stdout, /-1-of-2/u);
  assert.match(py.stdout, /-2-of-2/u);
  const token = /--entry ([0-9a-f]{16}-2-of-2)/u.exec(py.stdout)?.[1];
  assert.ok(token);
  diff(t, IDENTICAL, (a, l) => ["followups", "--done", "same-ref", "--entry", token, "--assets", a, "--ledger", l, "--now", NOW]);
});

await test("rekey handles unique, missing, conflict, invalid args, missing assets, and gates.json", (t) => {
  diff(t, BASE, (a, l) => ["followups", "--rekey", "task-active", "--ref", "org/repo#42", "--assets", a, "--ledger", l, "--now", NOW], {
    setup: (_, l) => writeFileSync(`${l}.gates.json`, gateFile([dActive]), { mode: 0o600 }),
    checkLedger: true,
  });
  diff(t, BASE, (a, l) => ["followups", "--rekey", "missing", "--ref", "task-new", "--assets", a, "--ledger", l, "--now", NOW]);
  diff(t, undefined, (a, l) => ["followups", "--rekey", "missing", "--ref", "task-new", "--assets", a, "--ledger", l, "--now", NOW]);
  diff(t, BASE, (a, l) => ["followups", "--rekey", "task-active", "--ref", "task-active", "--assets", a, "--now", NOW]);
  diff(t, BASE, (a, l) => ["followups", "--rekey", "task-active", "--ref", "bad ref", "--assets", a, "--now", NOW]);
  diff(t, BASE, (a, l) => ["followups", "--rekey", "task-active", "--assets", a, "--now", NOW]);
  diff(t, BASE, (a, l) => ["followups", "--rekey", "", "--ref", "task-new", "--assets", a, "--now", NOW]);
  diff(t, BASE, (a, l) => ["followups", "--rekey", "", "--entry", "abc", "--assets", a, "--now", NOW]);
  const conflict = BASE + "  - kind: ui-review\n    ref: task-moved\n    needs: ui-ux-review\n";
  diff(t, conflict, (a, l) => ["followups", "--rekey", "task-active", "--ref", "task-moved", "--assets", a, "--now", NOW]);
});

await test("rekey on ambiguous ref prints choices then --entry rekeys chosen entry", (t) => {
  const { py } = diff(t, AMBIGUOUS, (a, l) => ["followups", "--rekey", "dup-ref", "--ref", "moved-ref", "--assets", a, "--ledger", l, "--now", NOW]);
  const token = /--entry ([0-9a-f]{16}(?:-\d+-of-\d+)?)/u.exec(py.stdout)?.[1];
  assert.ok(token, `expected --entry token in:\n${py.stdout}`);
  diff(t, AMBIGUOUS, (a, l) => ["followups", "--rekey", "dup-ref", "--ref", "moved-ref", "--entry", token, "--assets", a, "--ledger", l, "--now", NOW]);
});

await test("rekey and done handle leading-dash refs passed with =", (t) => {
  const dashed = BASE.replace("task-active", "-dash-ref");
  diff(t, dashed, (a, l) => ["followups", "--rekey=-dash-ref", "--ref", "clean-ref", "--assets", a, "--ledger", l, "--now", NOW]);
  const dupDash = AMBIGUOUS.replaceAll("dup-ref", "-dup");
  diff(t, dupDash, (a, l) => ["followups", "--done=-dup", "--assets", a, "--ledger", l, "--now", NOW]);
});

await test("harnesses overlay applies preferences per active harness and preserves base otherwise", (t) => {
  const withHarness = [
    BASE,
    "harnesses:",
    "  claude-code:",
    "    preferences:",
    "      followups:",
    "        expire_after_days: 0",
    "  t3:",
    "    preferences:",
    "      daemon:",
    "        durability: on",
    "",
  ].join("\n");
  diff(t, withHarness, (a, l) => ["followups", "--expire", "--assets", a, "--ledger", l, "--now", NOW]);
  diff(t, withHarness, (a, l) => ["followups", "--expire", "--assets", a, "--ledger", l, "--now", NOW], {
    env: { AGENT_ORCHESTRATION_HARNESS: "claude-code" },
  });
  diff(t, withHarness, (a, l) => ["followups", "--add", "--ref", "h-add", "--assets", a, "--ledger", l, "--now", NOW], {
    env: { T3CODE_THREAD_ID: "thread-1" },
  });
  diff(t, withHarness, (a, l) => ["followups", "--done", "task-active", "--assets", a, "--ledger", l, "--now", NOW], {
    env: { T3CODE_THREAD_ID: "thread-1" },
  });
});

await test("done defers cleanly before write when gate digest hits a numeric followup field", (t) => {
  const dir = sandbox(t);
  const assets = join(dir, "assets.yaml");
  const ledger = join(dir, "ledger.jsonl");
  const seed = BASE.replace("needs: ui-ux-review", "needs: 42");
  writeFileSync(assets, seed, { mode: 0o600 });
  writeFileSync(`${ledger}.gates.json`, gateFile([dActive]), { mode: 0o600 });
  const res = runFollowups(["followups", "--done", "task-active", "--assets", assets, "--ledger", ledger, "--now", NOW], {
    home: dir,
    env: { HOME: dir },
  });
  assert.equal(res.status, "defer", JSON.stringify(res));
  assert.equal(readOpt(assets), seed, "assets.yaml must be untouched on defer");
  assert.deepEqual(
    readdirSync(dir).filter((n) => n.endsWith(".lock.sqlite")),
    [],
    "no lockfile created on defer",
  );
});
