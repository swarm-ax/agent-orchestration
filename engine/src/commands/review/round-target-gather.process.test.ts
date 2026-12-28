// `review-round` reads the target tip natively (Wave 6 RR-2): its answer and ledger rows equal
// Python's, and a case the engine cannot answer leaves the host untouched.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";

import { makeBox, makeRepo, NOW, pinUuid } from "./cra5a-fixtures.process.test.ts";
import { runReviewRoundCommand } from "./review-round-cli.ts";

const SCRIPTS = fileURLToPath(
  new URL("../../../../skills/agent-orchestration/scripts", import.meta.url),
);
// The fixtures' oracle drops stderr, and this comparison includes it.
const ORACLE = `
import sys, uuid
sys.path.insert(0, sys.argv[1])
uuid.uuid4 = lambda: uuid.UUID("00000000-0000-4000-8000-000000000000")
import orch
sys.exit(orch.main(sys.argv[2:]))
`;

function runPython(cwd: string, args: readonly string[], env: Record<string, string>) {
  const argv = ["-B", "-c", ORACLE, SCRIPTS, "review-round", ...args];
  const done = spawnSync("python3", argv, { cwd, env, encoding: "utf8", timeout: 30_000 });
  return { rc: done.status, stdout: done.stdout, stderr: done.stderr };
}

// The engine alone says why cross-PR lineage is off; the fixtures set AO_NO_DAEMON=1.
const NOTICE = "lineage: v1 r1 without cross-PR lineage (AO_NO_DAEMON=1 turns lineage off)\n";

type Repo = ReturnType<typeof makeRepo>;
type Scene = {
  /** Lines added to the policy of the target tip, over `- Repo-name: widget`. */
  readonly policy?: string;
  /** Reshapes the repository after the tip is committed; returns the reviewed range. */
  readonly shape?: (repo: Repo, tip: string) => readonly [base: string, head: string];
  readonly extra?: readonly string[];
};

function commit(repo: Repo, file: string, text: string): string {
  writeFileSync(join(repo.cwd, file), text);
  repo.git("add", file);
  repo.git("commit", "--allow-empty", "-m", file);
  return repo.git("rev-parse", "HEAD");
}

function scene(t: TestContext, { policy = "", shape, extra = [] }: Scene) {
  pinUuid(t);
  const repo = makeRepo();
  const tip = commit(repo, "AGENTS.md", `## Orchestration\n- Repo-name: widget\n${policy}`);
  repo.git("update-ref", "refs/remotes/origin/main", tip);
  const [base, head] = shape?.(repo, tip) ?? [tip, commit(repo, "a.txt", "3\n")];
  const box = makeBox();
  const args = [
    "--ref",
    "item-7",
    "--run-id",
    "run-rev-2",
    "--base",
    base,
    "--head",
    head,
    "--evidence",
    "diff",
    "--result",
    "clean",
    "--repo-dir",
    repo.cwd,
    "--assets",
    box.assets,
    "--now",
    NOW,
    ...extra,
    "--ledger",
  ];
  return { repo, box, args };
}

/** Python's answer and the engine's, each over its own ledger. */
function both(t: TestContext, shaped: Scene) {
  const { repo, box, args } = scene(t, shaped);
  const py = runPython(repo.cwd, [...args, box.pyLedger], box.env);
  const before = readdirSync(dirname(box.tsLedger));
  const argv = [...args, box.tsLedger];
  const ts = runReviewRoundCommand(argv, { cwd: repo.cwd, env: box.env });
  return { box, py, ts, before };
}

function handledAlike(t: TestContext, shaped: Scene): string {
  const { box, py, ts } = both(t, shaped);
  assert.ok(ts.status === "handled", JSON.stringify(ts));
  assert.deepEqual([ts.exitCode, ts.stdout, ts.stderr], [py.rc, py.stdout, py.stderr + NOTICE]);
  const rows = readFileSync(box.tsLedger, "utf8").replaceAll(box.tsLedger, box.pyLedger);
  assert.equal(rows, readFileSync(box.pyLedger, "utf8"));
  return py.stdout;
}

function deferredUntouched(t: TestContext, shaped: Scene, reason: string): string {
  const { box, py, ts, before } = both(t, shaped);
  assert.deepEqual(ts, { status: "defer", reason });
  assert.equal(readFileSync(box.tsLedger, "utf8"), "");
  assert.deepEqual(readdirSync(dirname(box.tsLedger)), before, "no lock or store may appear");
  assert.ok(!existsSync(`${box.tsLedger}.lock`));
  return py.stdout;
}

const TARGET = "target tip requires network or unported policy";
const rules = (value: string) => `- High risk: ${value}\n`;

void test("a valid target policy records the turn as Python does", (t) => {
  const out = handledAlike(t, { policy: '- Review-options: {"max_rounds": 5}\n' });
  assert.ok(!out.includes("warning:"), out);
});

void test("target High risk rules that miss the diff leave the risk alone", (t) => {
  const out = handledAlike(t, { policy: rules("docs/**") });
  assert.ok(!out.includes("risk promoted"), out);
});

void test("a stale target prints Python's warning", (t) => {
  const out = handledAlike(t, {
    shape: (repo, tip) => {
      repo.git("checkout", "-q", "-b", "side", `${tip}~1`);
      const base = commit(repo, "b.txt", "1\n");
      return [base, commit(repo, "b.txt", "2\n")];
    },
  });
  assert.ok(out.includes("warning: target origin/main does not contain the review base"), out);
});

void test("a diff the target High risk rules match defers before any write", (t) => {
  const out = deferredUntouched(
    t,
    { policy: rules("a.txt") },
    "promote reads the target's High risk rules",
  );
  assert.ok(out.includes("risk promoted to high"), out);
});

void test("an invalid target policy defers to Python's fallback warning", (t) => {
  const policy = '- Review-options: {"max_rounds": "many"}\n';
  const out = deferredUntouched(t, { policy }, "unsupported review inputs");
  assert.ok(out.includes("the target policy is invalid, so the checkout policy applies"), out);
});

void test("an unfetched target tip defers to Python's warning", (t) => {
  const out = deferredUntouched(
    t,
    {
      shape: (repo, tip) => {
        repo.git("update-ref", "-d", "refs/remotes/origin/main");
        return [tip, commit(repo, "a.txt", "3\n")];
      },
    },
    TARGET,
  );
  assert.ok(out.includes("target origin/main is not fetched"), out);
});

void test("--forge-state defers before any lock or write", (t) => {
  deferredUntouched(t, { extra: ["--forge-state", "forge.json"] }, "forge_state is not ported");
});
