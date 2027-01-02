// Shared fixture for the R4b binary activation test suite (Python oracle vs Node vs native binary).
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { TestContext } from "node:test";

import {
  cleanRow,
  git,
  makeRepoFixture,
} from "../../src/commands/landing/node-compositor-fixture.test.ts";
import { testCliEntry } from "../test-cli-entry.ts";
import {
  parsePyStubCalls,
  writeLandingShellAdapter,
  writePythonStubs,
} from "./landing-shell-stubs.fixture.ts";

export { cleanRow, git, parsePyStubCalls };

export const ORCH = join(
  resolve(import.meta.dirname, "../../.."),
  "skills/agent-orchestration/scripts/orch.py",
);
export const BRIDGE_PY = resolve(import.meta.dirname, "../../bridge.py");
export const REF = "github.com/org/demo#7";
const NOW = "2026-12-25T10:00:00+00:00";
export const TIMEOUT_MS = 60_000;
const POLICY = "## Orchestration\n- Repo-name: demo\n- Land: squash merge\n";
const NATIVE_BIN = process.env.AO_TEST_NATIVE_BIN;
const ISO_TS_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}[+-]\d{2}:\d{2}$/u;
const IDEMPOTENCY_KEY_RE = /^[0-9a-f]{32}$/u;
const KEYED_EVENTS = new Set(["review-round", "gate", "friction"]);

export type Engine = "python" | "node" | "native";
export type Row = Record<string, unknown>;
export type Snapshot = {
  rc: number | null;
  stdout: string;
  stderr: string;
  ledgerExists: boolean;
  ledgerBytes: string | undefined;
  seedBytes: string;
  ledgerDelta: unknown[];
  gates: unknown;
  receipt: unknown;
  opsLog: string;
  pyStubCalled: boolean;
};
type CallOpts = {
  seedRows?: readonly Row[];
  useGhStub?: boolean;
  withReceipt?: boolean;
  withNow?: boolean;
};
export type CaseFx = {
  readonly dir: string;
  readonly repo: string;
  readonly assets: string;
  readonly base: string;
  readonly head: string;
  readonly work: string;
  readonly bin: string;
  readonly calls: string;
  readonly pyStubLog: string;
  readonly forgeState: string;
  readonly adapter: string;
  readonly env: Readonly<Record<string, string>>;
  readonly stubPath: string;
  readonly run: (
    who: Engine,
    cmd: "land-check" | "review-round",
    args: readonly string[],
    opts?: CallOpts,
  ) => Snapshot;
  readonly setForge: (data: Readonly<Record<string, unknown>>) => void;
};

function writeFixtureFiles(dir: string, forgeFile: string, opsLog: string, mergedSha: string) {
  const catalog = join(dir, "catalog.yaml");
  const stubBin = join(dir, "py-stub-bin");
  const pyStubLog = join(dir, "python-called.log");
  const adapter = join(dir, "landing-adapter.sh");
  writeFileSync(
    catalog,
    "models:\n  - {id: engine-a, family: fam-a, tier: high}\n  - {id: engine-b, family: fam-b, tier: high}\n",
  );
  writePythonStubs(stubBin, pyStubLog);
  writeLandingShellAdapter(adapter, forgeFile, opsLog, mergedSha);
  return { catalog, stubBin, pyStubLog, adapter };
}

function readJsonOrRaw(path: string): unknown {
  if (!existsSync(path)) return undefined;
  const text = readFileSync(path, "utf8");
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return text;
  }
}

function normalizeReceipt(value: unknown): unknown {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return value;
  const copy = { ...(value as Row) };
  for (const key of ["checked_at", "created_at", "issued_at", "expires_at", "ts"]) {
    if (typeof copy[key] === "string") copy[key] = "<TS>";
  }
  if (typeof copy.review === "object" && copy.review !== null && !Array.isArray(copy.review)) {
    const rev = { ...(copy.review as Row) };
    if (typeof rev.checked_at === "string") rev.checked_at = "<TS>";
    copy.review = rev;
  }
  return copy;
}

export function parseLedgerDelta(
  path: string,
  seedText: string,
  normalizeTs: boolean,
): { exists: boolean; bytes: string | undefined; delta: unknown[] } {
  if (!existsSync(path)) {
    assert.equal(seedText, "", `seeded ledger disappeared: ${path}`);
    return { exists: false, bytes: undefined, delta: [] };
  }
  const full = readFileSync(path, "utf8");
  assert.ok(full.startsWith(seedText), `ledger truncated or rewritten: ${path}`);
  const delta = full
    .slice(seedText.length)
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => {
      const parsed = JSON.parse(line) as Row;
      const event = typeof parsed.event === "string" ? parsed.event : "";
      if (KEYED_EVENTS.has(event) || Object.hasOwn(parsed, "idempotency_key")) {
        assert.equal(
          typeof parsed.idempotency_key,
          "string",
          `missing idempotency_key on ${event} row: ${line}`,
        );
        assert.match(
          parsed.idempotency_key as string,
          IDEMPOTENCY_KEY_RE,
          `malformed idempotency_key on ${event} row: ${String(parsed.idempotency_key)}`,
        );
        parsed.idempotency_key = "<IDEMPOTENCY_KEY>";
      }
      if (normalizeTs && typeof parsed.ts === "string") {
        assert.match(parsed.ts, ISO_TS_RE, `unexpected ts format: ${parsed.ts}`);
        parsed.ts = "<TS>";
      }
      return parsed;
    });
  return { exists: true, bytes: full, delta };
}

export function makeCaseFixture(t: TestContext, policyExtra = ""): CaseFx {
  const fx = makeRepoFixture(POLICY + policyExtra);
  t.after(() => rmSync(fx.dir, { recursive: true, force: true }));
  writeFileSync(
    fx.assets,
    "providers:\n  - {id: pool-a, models: [engine-a]}\n  - {id: pool-b, models: [engine-b]}\n" +
      "preferences:\n  review: {cross_family_high_risk: false, max_rounds: 3}\n  landing: {merge_queue: off}\n",
  );
  const [work, bin] = [join(fx.dir, "work"), join(fx.dir, "gh-bin")];
  mkdirSync(work, { recursive: true });
  mkdirSync(bin, { recursive: true });
  const [calls, forgeState, opsLog] = [
    join(fx.dir, "calls.log"),
    join(fx.dir, "forge-state.json"),
    join(fx.dir, "adapter-ops.log"),
  ];
  const { catalog, stubBin, pyStubLog, adapter } = writeFixtureFiles(
    fx.dir,
    forgeState,
    opsLog,
    fx.head,
  );
  writeFileSync(calls, "");
  const setForge = (data: Readonly<Record<string, unknown>>) => {
    writeFileSync(
      forgeState,
      JSON.stringify({
        repo: "github.com/org/demo",
        target: REF,
        base: fx.base,
        head: fx.head,
        base_ref: "main",
        draft: false,
        merge_queue: false,
        checks: [{ name: "Validate", status: "passed", required: true }],
        ...data,
      }),
    );
  };
  setForge({});
  const baseEnv: Record<string, string> = {
    ...fx.env,
    XDG_STATE_HOME: join(fx.dir, "xdg-state"),
    AGENT_ORCHESTRATION_ASSETS: fx.assets,
    AO_HOST_ID: "host-r4b-suite",
    AO_LEDGER_INDEX: "0",
    AO_NO_DAEMON: "1",
    LANG: "C.UTF-8",
    _AO_HANDED_OFF: "1",
  };
  const stubPath = `${stubBin}:${fx.env.PATH ?? "/usr/bin:/bin"}`;
  const run: CaseFx["run"] = (engine, cmd, args, opts = {}) => {
    const runDir = join(work, engine);
    rmSync(runDir, { recursive: true, force: true });
    mkdirSync(runDir, { recursive: true });
    const [ledger, receipt] = [join(runDir, "ledger.jsonl"), join(runDir, "receipt.json")];
    const seedText = (opts.seedRows ?? []).map((row) => JSON.stringify(row) + "\n").join("");
    writeFileSync(ledger, seedText);
    rmSync(pyStubLog, { force: true });
    writeFileSync(calls, "");
    writeFileSync(opsLog, "");
    const fullArgs = [
      cmd,
      ...args,
      "--ledger",
      ledger,
      "--assets",
      fx.assets,
      "--catalog",
      catalog,
      ...(opts.withNow === true ? ["--now", NOW] : []),
      ...(opts.withReceipt === false ? [] : ["--write-receipt", receipt]),
    ];
    const isPy = engine === "python";
    const [runHome, runState] = [join(runDir, "home"), join(runDir, "xdg-state")];
    mkdirSync(runHome, { recursive: true });
    mkdirSync(runState, { recursive: true });
    const env: Record<string, string> = {
      ...baseEnv,
      HOME: runHome,
      XDG_STATE_HOME: runState,
      AO_ENGINE: isPy ? "python" : "ts",
      AO_ENGINE_SHADOW: "0",
      ...(isPy ? {} : { AO_ALLOW_PYTHON: "0" }),
      PATH: `${opts.useGhStub === true ? bin + ":" : ""}${isPy ? (fx.env.PATH ?? "/usr/bin:/bin") : stubPath}`,
    };
    let [file, argv]: [string, string[]] = ["python3", ["-B", ORCH, ...fullArgs]];
    if (engine === "node") [file, argv] = [process.execPath, [testCliEntry(), ...fullArgs]];
    else if (engine === "native") {
      assert.ok(
        NATIVE_BIN !== undefined && existsSync(NATIVE_BIN),
        `invalid AO_TEST_NATIVE_BIN: ${NATIVE_BIN}`,
      );
      [file, argv] = [NATIVE_BIN, fullArgs];
    }
    const res = spawnSync(file, argv, {
      cwd: fx.repo,
      env,
      encoding: "utf8",
      input: "",
      timeout: TIMEOUT_MS,
    });
    assert.ifError(res.error);
    const norm = (s: string) => s.replaceAll(ledger, "<LEDGER>").replaceAll(receipt, "<RECEIPT>");
    const ledgerInfo = parseLedgerDelta(ledger, seedText, opts.withNow !== true);
    const gatesRaw = readJsonOrRaw(ledger + ".gates.json");
    return {
      rc: res.status,
      stdout: norm(res.stdout),
      stderr: norm(res.stderr),
      ledgerExists: ledgerInfo.exists,
      ledgerBytes: ledgerInfo.bytes,
      seedBytes: seedText,
      ledgerDelta: ledgerInfo.delta,
      gates:
        gatesRaw !== undefined
          ? (JSON.parse(norm(JSON.stringify(gatesRaw))) as unknown)
          : undefined,
      receipt: normalizeReceipt(readJsonOrRaw(receipt)),
      opsLog: existsSync(opsLog) ? readFileSync(opsLog, "utf8") : "",
      pyStubCalled: existsSync(pyStubLog),
    };
  };
  return {
    dir: fx.dir,
    repo: fx.repo,
    assets: fx.assets,
    base: fx.base,
    head: fx.head,
    work,
    bin,
    calls,
    pyStubLog,
    forgeState,
    adapter,
    env: baseEnv,
    stubPath,
    run,
    setForge,
  };
}

export function assertMatches(
  actual: Snapshot,
  expected: Snapshot,
  label: string,
  expectedStderr?: string,
): void {
  assert.equal(actual.pyStubCalled, false, `${label}: TS engine must never invoke Python`);
  assert.equal(
    actual.rc,
    expected.rc,
    `${label}: rc mismatch\nactual:\n${actual.stdout}${actual.stderr}\nexpected:\n${expected.stdout}${expected.stderr}`,
  );
  assert.equal(actual.stdout, expected.stdout, `${label}: stdout mismatch`);
  assert.equal(actual.stderr, expectedStderr ?? expected.stderr, `${label}: stderr mismatch`);
  assert.equal(actual.ledgerExists, expected.ledgerExists, `${label}: ledger existence mismatch`);
  assert.deepEqual(actual.ledgerDelta, expected.ledgerDelta, `${label}: ledger delta mismatch`);
  assert.deepEqual(actual.gates, expected.gates, `${label}: gates mismatch`);
  assert.deepEqual(actual.receipt, expected.receipt, `${label}: receipt mismatch`);
  assert.equal(actual.opsLog, expected.opsLog, `${label}: adapter opsLog mismatch`);
}

export function commitFile(repo: string, file: string, body: string, msg: string): string {
  const full = join(repo, file);
  mkdirSync(resolve(full, ".."), { recursive: true });
  writeFileSync(full, body);
  git(repo, ["add", file]);
  git(repo, ["commit", "-qm", msg]);
  return git(repo, ["rev-parse", "HEAD"]);
}

export function makeAutoMerge(fx: CaseFx): { base1: string; merged: string } {
  git(fx.repo, ["checkout", "-q", "main"]);
  const base1 = commitFile(fx.repo, "upstream.txt", "upstream\n", "upstream");
  git(fx.repo, ["update-ref", "refs/remotes/origin/main", base1]);
  git(fx.repo, ["checkout", "-q", "feat"]);
  git(fx.repo, ["merge", "--no-ff", "-qm", "auto-merge", base1]);
  return { base1, merged: git(fx.repo, ["rev-parse", "HEAD"]) };
}

export function prepareAutoMergeReview(
  fx: CaseFx,
  opts?: { withSpyAttributes?: boolean },
): {
  base1: string;
  merged: string;
  oldBase: string;
  oldHead: string;
  seedRows: Row[];
} {
  let [oldBase, oldHead] = [fx.base, fx.head];
  if (opts?.withSpyAttributes === true) {
    git(fx.repo, ["checkout", "-q", "main"]);
    oldBase = commitFile(
      fx.repo,
      ".gitattributes",
      "*.txt filter=spy merge=spydriver\n",
      "spy gitattributes",
    );
    git(fx.repo, ["update-ref", "refs/remotes/origin/main", oldBase]);
    git(fx.repo, ["checkout", "-qb", "spy-feat", oldBase]);
    oldHead = commitFile(fx.repo, "feat.txt", "feature change\n", "feat");
    git(fx.repo, ["checkout", "-q", "main"]);
    git(fx.repo, ["branch", "-f", "feat", oldHead]);
  }
  const { base1, merged } = makeAutoMerge(fx);
  const impl = (base: string, head: string): Row => ({
    event: "implementation",
    repo: "demo",
    ref: REF,
    role: "implementer",
    provider: "pool-a",
    model: "engine-a",
    effort: "high",
    family: "fam-a",
    base,
    head,
    ts: "2026-12-25T09:00:00+00:00",
  });
  const baseImpl = impl(oldBase, oldHead);
  const pre = fx.run(
    "python",
    "review-round",
    [
      "--ref",
      REF,
      "--run-id",
      "r-pre-merge",
      "--result",
      "clean",
      "--evidence",
      "unit:ok",
      "--base",
      oldBase,
      "--head",
      oldHead,
      "--reviewer",
      "pool-b:engine-b@high",
      "--implementer",
      "engine-a",
      "--repo-dir",
      fx.repo,
    ],
    { seedRows: [baseImpl], withReceipt: false, withNow: true },
  );
  assert.equal(pre.rc, 0, pre.stdout + pre.stderr);
  const preRow = pre.ledgerDelta.find(
    (r): r is Row => typeof r === "object" && r !== null && (r as Row).event === "review-round",
  );
  assert.ok(preRow !== undefined, "expected seeded review-round row");
  return { base1, merged, oldBase, oldHead, seedRows: [baseImpl, impl(base1, merged), preRow] };
}
