import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  closeSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import test from "node:test";

import { PROCESS_HANG_TIMEOUT_MS } from "../../tooling/process-timeout.fixture.ts";
import { pythonRegex } from "../parity/regex.ts";
import {
  assets,
  type Fields,
  lines,
  NOW,
  receipt,
  ref,
  root,
  rounds,
} from "./verdict-harness.process.test.ts";

// The real CLI with Python disallowed against `orch.py`, on calls that name an observation, an
// expected receipt, or an optional flag.
const orch = join(root, "skills/agent-orchestration/scripts/orch.py");
const cli = join(root, "engine/src/cli.ts");
const rung = "claude:claude-opus-5-5@high";
const VOLATILE = pythonRegex(String.raw`"(?:idempotency_key|fingerprint)": ?"[0-9a-f]+"`, "g");

type Spec = {
  args: string[];
  /** The exit code both sides give. */
  code: number;
  /** Text Python prints, so that a case cannot pass by refusing earlier than it means to. */
  says: string;
  ledger?: string;
  work?: Record<string, string>;
  assets?: string;
  stdin?: string;
};

const call = (over: Record<string, string>): string[] =>
  Object.entries({ "--harness": "t3", "--ref": ref, "--now": NOW, ...over }).flatMap(
    ([name, value]) => [name, value],
  );
const settings = {
  "--provider": "claude",
  "--model": "claude-opus-5-5",
  "--effort": "high",
  "--service-tier": "default",
  "--worker-run": "run-1",
};
const direct = (over: Record<string, string> = {}) =>
  call({ "--expected": rung, ...settings, ...over });
const bound = (over: Record<string, string> = {}) =>
  call({ "--selection": "sel-1", ...settings, ...over });
const seenBy = (kind: "--expected" | "--selection", over: Record<string, string> = {}) =>
  call({ [kind]: kind === "--expected" ? rung : "sel-1", "--observed": "seen.json", ...over });
const seen = (over: Fields = {}): Record<string, string> => ({
  "seen.json": JSON.stringify({
    providerInstanceId: "claude",
    model: "claude-opus-5-5",
    effort: "high",
    serviceTier: "default",
    childRunId: "run-1",
    childThreadId: "thread-1",
    ...over,
  }),
});
const selected = (over: Fields = {}): Record<string, string> => ({
  "row.json": JSON.stringify({
    event: "select",
    provider: "claude",
    model: "claude-opus-5-5",
    effort: "high",
    role: "implementer",
    ...over,
  }),
});
const own = lines(receipt());
const ok = { code: 0, says: "dispatch-check: ok" };
const missing = (field: string) => ({ code: 0, says: `dispatch-check: unverified (${field})` });
const exclusive = { code: 1, says: "pass --observed FILE|- or the observed setting flags" };
const unreadable = { code: 1, says: "pass a readable JSON object with --observed" };
const badExpected = { code: 1, says: "pass --expected P:M@E" };
const catalog = join(root, "skills/agent-orchestration/catalog.yaml");
const transcript = JSON.stringify({
  type: "assistant",
  sessionId: "s1",
  message: { model: "claude-opus-5-5", usage: { speed: "standard" } },
});

const cases: Record<string, Spec> = {
  "an empty setting is missing": { args: direct({ "--effort": "" }), ...missing("effort") },
  "an unprintable setting is missing": { args: direct({ "--model": "a\nb" }), ...missing("model") },
  "an empty setting, with a receipt": {
    args: bound({ "--provider": "" }),
    ledger: own,
    ...missing("provider"),
  },
  "a tier the pool counts as standard": { args: direct({ "--service-tier": "Auto" }), ...ok },
  "a standard tier, with a receipt": {
    args: bound({ "--service-tier": "standard" }),
    ledger: own,
    ...ok,
  },
  "a turn that is not ASCII": { args: direct({ "--worker-run": "é" }), ...ok },
  "a named catalog": { args: direct({ "--catalog": catalog }), ...ok },
  "a named catalog, with a receipt": { args: bound({ "--catalog": catalog }), ledger: own, ...ok },
  "metered approval of an unmetered pool": {
    args: [...direct(), "--pay-per-use-approved"],
    ...ok,
  },
  "the checkout's own repository name": { args: direct({ "--repo-name": "o/r" }), ...ok },
  "an orchestrator past the review cap": {
    args: direct({ "--role": "orchestrator" }),
    ledger: lines(...rounds(3)),
    ...ok,
  },
  "the review cap before a bad --expected": {
    args: direct({ "--expected": "foo" }),
    ledger: lines(...rounds(3)),
    code: 3,
    says: "review-round --cap",
  },
  "a malformed --expected": { args: direct({ "--expected": "foo" }), ...badExpected },
  "an unknown expected tier": { args: direct({ "--expected": `${rung},x` }), ...badExpected },
  "a plain malformed --expected beside state": {
    args: ["--ref", "topic", "--expected", "foo"],
    ...badExpected,
  },
  "an expected select row": {
    args: direct({ "--expected": "@row.json" }),
    work: selected(),
    ...ok,
  },
  "an expected row that names its rung": {
    args: direct({ "--expected": "@row.json" }),
    work: selected({ requested: rung, model: null }),
    ...ok,
  },
  "an expected row of another event": {
    args: direct({ "--expected": "@row.json" }),
    work: selected({ event: "log" }),
    code: 1,
    says: "pass a select ledger row",
  },
  "an expected row without a model": {
    args: direct({ "--expected": "@row.json" }),
    work: selected({ model: "unknown" }),
    ...badExpected,
  },
  "an expected row of another role": {
    args: direct({ "--expected": "@row.json", "--role": "reviewer" }),
    work: selected(),
    code: 1,
    says: "match --role 'reviewer'",
  },
  "an expected file that is absent": {
    args: direct({ "--expected": "@row.json" }),
    code: 1,
    says: "pass a readable JSON select receipt",
  },
  "an observation of another turn": {
    args: seenBy("--expected", { "--worker-run": "run-2" }),
    work: seen(),
    code: 1,
    says: "or pass --worker-run=run-1",
  },
  "an observation of the given turn": {
    args: seenBy("--expected", { "--worker-run": "run-1" }),
    work: seen(),
    ...ok,
  },
  "a malformed observed turn without a receipt": {
    args: seenBy("--expected"),
    work: seen({ childRunId: "a b", childThreadId: 5 }),
    ...ok,
  },
  "duplicate and foreign options": {
    args: seenBy("--expected"),
    work: seen({
      options: [{ id: 5 }, "x", { id: "effort", value: "low" }, { id: "effort", value: "high" }],
    }),
    ...ok,
  },
  "an observation without a turn, with a receipt": {
    args: seenBy("--selection"),
    ledger: own,
    work: seen({ childRunId: null }),
    code: 1,
    says: "pass the worker turn ID",
  },
  "a stale receipt before its observation": {
    args: seenBy("--selection"),
    ledger: lines(receipt({ ts: "2026-02-01T11:00:00+00:00" })),
    code: 1,
    says: "receipt expired",
  },
  "standard input that is no JSON": {
    args: seenBy("--expected", { "--observed": "-" }),
    stdin: "nope",
    ...unreadable,
  },
  "a Claude transcript": {
    args: seenBy("--selection", { "--harness": "claude", "--worker-run": "run-1" }),
    ledger: own,
    work: { "seen.json": transcript },
    ...missing("provider, effort"),
  },
  "a Codex transcript": {
    args: seenBy("--expected", { "--harness": "codex" }),
    work: {
      "seen.json": JSON.stringify({
        type: "turn_context",
        payload: { model: "claude-opus-5-5", effort: "high" },
      }),
    },
    ...missing("provider, service_tier"),
  },
};
for (const kind of ["--expected", "--selection"] as const) {
  const at = `${kind}: `;
  const ledger = kind === "--selection" ? { ledger: own } : {};
  const named = { args: seenBy(kind), ...ledger };
  cases[`${at}settings beside an observation`] = {
    ...named,
    args: seenBy(kind, { "--model": "" }),
    work: seen(),
    ...exclusive,
  };
  cases[`${at}an absent observation`] = { ...named, ...unreadable };
  cases[`${at}an empty --observed`] = {
    ...named,
    args: seenBy(kind, { "--observed": "" }),
    ...unreadable,
  };
  cases[`${at}an observation that is no JSON`] = {
    ...named,
    work: { "seen.json": "{" },
    ...unreadable,
  };
  cases[`${at}an observation that is a list`] = {
    ...named,
    work: { "seen.json": "[]" },
    code: 1,
    says: "pass one JSON object",
  };
  cases[`${at}settings of other types`] = {
    ...named,
    work: seen({ providerInstanceId: null, model: 3 }),
    ...missing("provider, model"),
  };
}

function run(spec: Spec, base: string, native: boolean) {
  const [home, work] = [join(base, "home"), join(base, "work")];
  mkdirSync(home, { recursive: true });
  mkdirSync(work);
  writeFileSync(join(home, "assets.yaml"), spec.assets ?? assets);
  if (spec.ledger !== undefined) writeFileSync(join(home, "ledger.jsonl"), spec.ledger);
  for (const [name, text] of Object.entries(spec.work ?? {})) writeFileSync(join(work, name), text);
  writeFileSync(join(work, "AGENTS.md"), "## Orchestration\n\n- Repo-name: r\n");
  const env = {
    PATH: process.env.PATH,
    HOME: home,
    AGENT_ORCHESTRATION_ASSETS: join(home, "assets.yaml"),
    AO_HOST_ID: "host",
    AO_LEDGER_CACHE: "0",
    AO_OFFLINE: "1",
    LANG: "C.UTF-8",
    PYTHONDONTWRITEBYTECODE: "1",
  };
  for (const args of [
    ["init", "-q", work],
    ["-C", work, "remote", "add", "origin", "https://github.com/o/r.git"],
  ])
    assert.equal(spawnSync("git", args, { env }).status, 0);
  const input = join(base, "input");
  writeFileSync(input, spec.stdin ?? "");
  const fd = openSync(input, "r");
  try {
    const [bin, script, more] = native
      ? [process.execPath, cli, { AO_ENGINE: "ts", AO_ALLOW_PYTHON: "0" }]
      : ["python3", orch, { AO_ENGINE: "python", AO_NATIVE: "0" }];
    const done = spawnSync(bin, [script, "dispatch-check", ...spec.args], {
      cwd: work,
      encoding: "utf8",
      env: { ...env, ...more },
      stdio: [fd, "pipe", "pipe"],
      timeout: PROCESS_HANG_TIMEOUT_MS,
    });
    const plain = (text: string) => text.replaceAll(base, "<BASE>").replaceAll(VOLATILE, "<KEY>");
    const files = readdirSync(home, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile() && !entry.parentPath.includes("engine-calls"))
      .map((entry) => join(entry.parentPath, entry.name))
      .sort()
      .map((path) => [
        path.slice(base.length),
        path.endsWith(".sqlite") ? "" : plain(readFileSync(path, "latin1")),
      ]);
    return {
      code: done.status,
      stdout: plain(done.stdout),
      stderr: plain(done.stderr),
      files,
    };
  } finally {
    closeSync(fd);
  }
}

for (const [name, spec] of Object.entries(cases))
  void test(`dispatch-check without Python: ${name}`, () => {
    const base = realpathSync(mkdtempSync("/tmp/dispatch-observations-"));
    try {
      const python = run(spec, join(base, "python"), false);
      assert.equal(python.code, spec.code, python.stdout + python.stderr);
      assert.ok(python.stdout.includes(spec.says), python.stdout);
      assert.deepEqual(run(spec, join(base, "engine"), true), python);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

// Python settles these itself, so a call it accepts or refuses in its own words is never the
// engine's identity hold (exit 3).
for (const [name, args, ledger] of [
  ["another repository under --expected", direct({ "--repo-name": "other" }), ""],
  ["a repository name that is not ASCII", direct({ "--repo-name": "é" }), ""],
  ["an unknown receipt", bound({ "--repo-name": "r", "--selection": "none" }), own],
] as const)
  void test(`dispatch-check without Python: ${name} is no hold`, () => {
    const base = realpathSync(mkdtempSync("/tmp/dispatch-observations-"));
    try {
      const spec = { args, code: 0, says: "", ledger };
      const python = run(spec, join(base, "python"), false);
      const engine = run(spec, join(base, "engine"), true);
      assert.ok(python.code === 0 || python.code === 1, python.stdout);
      assert.deepEqual([engine.code, engine.stdout], [1, ""]);
      assert.equal(readFileSync(join(base, "engine/home/ledger.jsonl"), "utf8"), ledger);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });
