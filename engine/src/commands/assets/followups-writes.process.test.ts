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

import { pythonRegex } from "../../parity/regex.ts";
import { runFollowups } from "./entry.ts";

const ENTRY_TOK_RE = pythonRegex(String.raw`--entry ([0-9a-f]{16}(?:-\d+-of-\d+)?)`);
const ENTRY_2OF2_RE = pythonRegex(String.raw`--entry ([0-9a-f]{16}-2-of-2)`);
const ONE_OF_TWO_RE = pythonRegex(String.raw`-1-of-2`);

const REPO_ROOT = new URL("../../../../", import.meta.url).pathname;
const ORCH_PY = join(REPO_ROOT, "skills/agent-orchestration/scripts/orch.py");
const NOW = "2026-12-25T10:20:30+00:00";
const fu = (a: string, l: string, ...rest: string[]) => [
  "followups",
  ...rest,
  "--assets",
  a,
  "--ledger",
  l,
  "--now",
  NOW,
];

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
const fuDigest = (f: Record<string, unknown>) =>
  createHash("sha256")
    .update(
      JSON.stringify({
        after: f.after ?? null,
        fail_on_low: f.fail_on_low ?? null,
        kind: f.kind ?? null,
        needs: f.needs ?? null,
        on_recovery: f.on_recovery ?? null,
        ref: f.ref ?? null,
      }),
    )
    .digest("hex");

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
  mkArgs: (a: string, l: string) => string[],
  opts?: {
    setup?: (dir: string, ledger: string) => void;
    env?: NodeJS.ProcessEnv;
    checkLedger?: boolean;
  },
) {
  const pyHome = sandbox(t);
  const enHome = sandbox(t);
  const [pyA, enA] = [join(pyHome, "assets.yaml"), join(enHome, "assets.yaml")];
  const [pyL, enL] = [join(pyHome, "ledger.jsonl"), join(enHome, "ledger.jsonl")];
  if (seed !== undefined) {
    writeFileSync(pyA, seed, { mode: 0o600 });
    writeFileSync(enA, seed, { mode: 0o600 });
  }
  opts?.setup?.(pyHome, pyL);
  opts?.setup?.(enHome, enL);
  const py = runPy(pyHome, mkArgs(pyA, pyL), opts?.env);
  const en = runFollowups(mkArgs(enA, enL), { home: enHome, env: { HOME: enHome, ...opts?.env } });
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
  if (opts?.checkLedger === true)
    assert.deepEqual(normLedger(readOpt(enL)), normLedger(readOpt(pyL)), "ledger.jsonl mismatch");
  return { py, en };
}

const gateFile = (followups: string[], gate = "review-round", ref = "repo/#12") =>
  `${JSON.stringify({ [`${gate}:${ref}`]: { gate, ref, reason: "review-followup-ready", inputs: "abc", grants: {}, retry_after: null, followups } })}\n`;
const dActive = fuDigest({ kind: "ui-review", ref: "task-active", needs: "ui-ux-review" });
const dOther = fuDigest({ kind: "resume", ref: "task-old", needs: "any", on_recovery: true });

await test("done with gates.json clears gate and appends resolved-followups-done", (t) => {
  diff(t, BASE, (a, l) => fu(a, l, "--done", "task-active"), {
    setup: (_, l) => writeFileSync(`${l}.gates.json`, gateFile([dActive]), { mode: 0o600 }),
    checkLedger: true,
  });
});

await test("done with gates.json decrements remaining followups without appending ledger", (t) => {
  diff(t, BASE, (a, l) => fu(a, l, "--done", "task-active"), {
    setup: (_, l) => writeFileSync(`${l}.gates.json`, gateFile([dActive, dOther]), { mode: 0o600 }),
    checkLedger: true,
  });
});

await test("done with unrelated or corrupt gates.json matches Python", (t) => {
  diff(t, BASE, (a, l) => fu(a, l, "--done", "task-active"), {
    setup: (_, l) => writeFileSync(`${l}.gates.json`, gateFile([dOther]), { mode: 0o600 }),
    checkLedger: true,
  });
  diff(t, BASE, (a, l) => fu(a, l, "--done", "task-active"), {
    setup: (_, l) => writeFileSync(`${l}.gates.json`, "not-json\n", { mode: 0o600 }),
    checkLedger: true,
  });
});

await test("done with symlinked ledger and gates.json matches Python", (t) => {
  const [pyHome, enHome] = [sandbox(t), sandbox(t)];
  for (const h of [pyHome, enHome]) {
    writeFileSync(join(h, "assets.yaml"), BASE, { mode: 0o600 });
    const real = join(h, "real.jsonl");
    writeFileSync(real, "", { mode: 0o600 });
    writeFileSync(`${real}.gates.json`, gateFile([dActive]), { mode: 0o600 });
    symlinkSync(real, join(h, "link.jsonl"));
  }
  const py = runPy(
    pyHome,
    fu(join(pyHome, "assets.yaml"), join(pyHome, "link.jsonl"), "--done", "task-active"),
  );
  const en = runFollowups(
    fu(join(enHome, "assets.yaml"), join(enHome, "link.jsonl"), "--done", "task-active"),
    { home: enHome, env: { HOME: enHome } },
  );
  assert.equal(en.status, "handled", JSON.stringify(en));
  assert.equal(en.exitCode, py.status);
  assert.equal(en.stdout.replaceAll(enHome, "<HOME>"), py.stdout.replaceAll(pyHome, "<HOME>"));
  assert.equal(
    readOpt(join(enHome, "real.jsonl.gates.json")),
    readOpt(join(pyHome, "real.jsonl.gates.json")),
  );
  assert.deepEqual(
    normLedger(readOpt(join(enHome, "real.jsonl"))),
    normLedger(readOpt(join(pyHome, "real.jsonl"))),
  );
});

await test("done on ambiguous ref prints choices then --entry clears selected followup", (t) => {
  const { py } = diff(t, AMBIGUOUS, (a, l) => fu(a, l, "--done", "dup-ref"));
  const token = ENTRY_TOK_RE.exec(py.stdout)?.[1];
  assert.ok(token !== undefined && token !== "", py.stdout);
  diff(t, AMBIGUOUS, (a, l) => fu(a, l, "--done", "dup-ref", "--entry", token));
  diff(t, AMBIGUOUS, (a, l) => fu(a, l, "--done", "dup-ref", "--entry", "deadbeefdeadbeef"));
  diff(t, AMBIGUOUS, (a, l) => fu(a, l, "--done", "missing", "--entry", token));
});

await test("done on identical duplicate followups disambiguates with -1-of-2 / -2-of-2", (t) => {
  const { py } = diff(t, IDENTICAL, (a, l) => fu(a, l, "--done", "same-ref"));
  assert.ok(ONE_OF_TWO_RE.test(py.stdout), py.stdout);
  const token = ENTRY_2OF2_RE.exec(py.stdout)?.[1];
  assert.ok(token !== undefined && token !== "", py.stdout);
  diff(t, IDENTICAL, (a, l) => fu(a, l, "--done", "same-ref", "--entry", token));
});

await test("rekey handles unique, missing, conflict, invalid args, missing assets, and gates.json", (t) => {
  diff(t, BASE, (a, l) => fu(a, l, "--rekey", "task-active", "--ref", "org/repo#42"), {
    setup: (_, l) => writeFileSync(`${l}.gates.json`, gateFile([dActive]), { mode: 0o600 }),
    checkLedger: true,
  });
  diff(t, BASE, (a, l) => fu(a, l, "--rekey", "missing", "--ref", "task-new"));
  diff(t, undefined, (a, l) => fu(a, l, "--rekey", "missing", "--ref", "task-new"));
  diff(t, BASE, (a, l) => fu(a, l, "--rekey", "task-active", "--ref", "task-active"));
  diff(t, BASE, (a, l) => fu(a, l, "--rekey", "task-active", "--ref", "bad ref"));
  diff(t, BASE, (a, l) => fu(a, l, "--rekey", "task-active"));
  diff(t, BASE, (a, l) => fu(a, l, "--rekey", "", "--ref", "task-new"));
  diff(t, BASE, (a, l) => fu(a, l, "--rekey", "", "--entry", "abc"));
  const conflict = `${BASE}  - kind: ui-review\n    ref: task-moved\n    needs: ui-ux-review\n`;
  diff(t, conflict, (a, l) => fu(a, l, "--rekey", "task-active", "--ref", "task-moved"));
});

await test("rekey on ambiguous ref prints choices then --entry rekeys chosen entry", (t) => {
  const { py } = diff(t, AMBIGUOUS, (a, l) => fu(a, l, "--rekey", "dup-ref", "--ref", "moved-ref"));
  const token = ENTRY_TOK_RE.exec(py.stdout)?.[1];
  assert.ok(token !== undefined && token !== "", py.stdout);
  diff(t, AMBIGUOUS, (a, l) =>
    fu(a, l, "--rekey", "dup-ref", "--ref", "moved-ref", "--entry", token),
  );
});

await test("rekey and done handle leading-dash refs passed with =", (t) => {
  diff(t, BASE.replace("task-active", "-dash-ref"), (a, l) =>
    fu(a, l, "--rekey=-dash-ref", "--ref", "clean-ref"),
  );
  diff(t, AMBIGUOUS.replaceAll("dup-ref", "-dup"), (a, l) => fu(a, l, "--done=-dup"));
});

await test("harnesses overlay applies preferences per active harness and preserves base otherwise", (t) => {
  const withHarness = `${BASE}harnesses:\n  claude-code:\n    preferences:\n      followups:\n        expire_after_days: 0\n  t3:\n    preferences:\n      daemon:\n        durability: on\n`;
  diff(t, withHarness, (a, l) => fu(a, l, "--expire"));
  diff(t, withHarness, (a, l) => fu(a, l, "--expire"), {
    env: { AGENT_ORCHESTRATION_HARNESS: "claude-code" },
  });
  diff(t, withHarness, (a, l) => fu(a, l, "--add", "--ref", "h-add"), {
    env: { T3CODE_THREAD_ID: "thread-1" },
  });
  diff(t, withHarness, (a, l) => fu(a, l, "--done", "task-active"), {
    env: { T3CODE_THREAD_ID: "thread-1" },
  });
});

await test("done defers cleanly before write when gate digest hits a numeric followup field", (t) => {
  const dir = sandbox(t);
  const [assets, ledger] = [join(dir, "assets.yaml"), join(dir, "ledger.jsonl")];
  const seed = BASE.replace("needs: ui-ux-review", "needs: 42");
  writeFileSync(assets, seed, { mode: 0o600 });
  writeFileSync(`${ledger}.gates.json`, gateFile([dActive]), { mode: 0o600 });
  const res = runFollowups(fu(assets, ledger, "--done", "task-active"), {
    home: dir,
    env: { HOME: dir },
  });
  assert.equal(res.status, "defer", JSON.stringify(res));
  assert.equal(readOpt(assets), seed);
  assert.deepEqual(
    readdirSync(dir).filter((n) => n.endsWith(".lock.sqlite")),
    [],
  );
});
