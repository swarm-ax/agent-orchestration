// Shared read-time `repo_aliases` parity test across all 5 TS readers (Part of #618).
// Proves `history`, `select`, `review-round`, `land-check`, and `ledger-check` produce the exact
// same exit code and normalized output on an unmigrated ledger (mixed `old-demo` + `demo` rows with
// `preferences.ledger.repo_aliases: { old-demo: demo }`) as on the same ledger migrated to `demo`,
// and match `orch.py` byte for byte on both setups.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import test from "node:test";

import { runLedgerCommand } from "../../commands-ledger/entry.ts";
import { runSelect } from "../../commands-routing/entry.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { landCheckCmd } from "../landing/entry-p9b.ts";
import { runReviewRoundCommand } from "../review/review-round-cli.ts";

const ROOT = resolve(import.meta.dirname, "../../../..");
const ORCH = join(ROOT, "skills/agent-orchestration/scripts/orch.py");
const NOW = "2026-12-02T12:00:00Z";
const GIT_ENV = {
  GIT_AUTHOR_NAME: "Test",
  GIT_AUTHOR_EMAIL: "test@example.com",
  GIT_COMMITTER_NAME: "Test",
  GIT_COMMITTER_EMAIL: "test@example.com",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
};

const ASSETS = [
  "version: 1",
  "preferences:",
  "  pay_per_use: never",
  "  selection:",
  "    receipt_ttl_hours: 876000",
  "  ledger:",
  "    repo_aliases:",
  "      old-demo: demo",
  "  review:",
  "    cross_family_high_risk: false",
  "providers:",
  "  - id: claude",
  "    status: ok",
  "  - id: codex",
  "    status: ok",
  "",
].join("\n");

interface CmdOutput {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

interface Fixture {
  readonly dir: string;
  readonly repo: string;
  readonly base: string;
  readonly head: string;
  readonly env: Readonly<Record<string, string>>;
  readonly unmigrated: string;
  readonly migrated: string;
}

interface Sandbox {
  readonly home: string;
  readonly assetsPath: string;
  readonly ledger: string;
  readonly env: Readonly<Record<string, string>>;
}

function git(cwd: string, args: readonly string[]): string {
  const res = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    env: { ...process.env, ...GIT_ENV },
  });
  assert.equal(res.status, 0, `git ${args.join(" ")} failed: ${res.stderr}`);
  return res.stdout.trim();
}

function row(data: Record<string, unknown>): string {
  return `${JSON.stringify(data)}\n`;
}

function buildLedger(base: string, head: string): string {
  return [
    row({
      ts: "2026-12-01T10:00:00+00:00",
      event: "select",
      repo: "old-demo",
      ref: "item-1",
      run_id: "sel-old-1",
      role: "implementer",
      provider: "claude",
      model: "claude-opus-5-5",
      effort: "high",
      complexity: "standard",
      risk: "low",
    }),
    row({
      ts: "2026-12-01T10:05:00+00:00",
      event: "complete",
      repo: "old-demo",
      ref: "item-1",
      run_id: "sel-old-1",
      role: "implementer",
      outcome: "ok",
      findings: 0,
    }),
    row({
      ts: "2026-12-01T10:10:00+00:00",
      event: "select",
      repo: "demo",
      ref: "item-2",
      run_id: "sel-new-2",
      role: "implementer",
      provider: "codex",
      model: "gpt-6-2-sol",
      effort: "high",
      complexity: "standard",
      risk: "low",
    }),
    row({
      ts: "2026-12-01T10:15:00+00:00",
      event: "complete",
      repo: "demo",
      ref: "item-2",
      run_id: "sel-new-2",
      role: "implementer",
      outcome: "ok",
      findings: 0,
    }),
    row({
      ts: "2026-12-01T10:18:00+00:00",
      event: "gate",
      gate: "land-check",
      repo: "old-demo",
      ref: "demo/item-1",
      reason: "review-missing",
    }),
    row({
      ts: "2026-12-01T10:19:00+00:00",
      event: "gate",
      gate: "land-check",
      repo: "demo",
      ref: "demo/item-2",
      reason: "resolved-changed",
    }),
    row({
      ts: "2026-12-01T10:20:00+00:00",
      event: "review-round",
      repo: "old-demo",
      ref: "item-4",
      run_id: "rev-4",
      role: "reviewer",
      provider: "codex",
      model: "gpt-6-2-sol",
      effort: "high",
      base,
      head,
      result: "clean",
      dirty: false,
      evidence: ["diff-ok"],
    }),
  ].join("");
}

function makeFixture(withOrigin = false): Fixture {
  const dir = mkdtempSync(join(process.env.TMPDIR ?? "/tmp", "ao-repo-aliases-5-"));
  const repo = join(dir, "demo");
  mkdirSync(repo, { recursive: true });
  git(repo, ["init", "-b", "main"]);
  writeFileSync(
    join(repo, "AGENTS.md"),
    "## Orchestration\n- Repo-name: demo\n- Land: squash merge\n",
  );
  git(repo, ["add", "AGENTS.md"]);
  git(repo, ["commit", "-m", "base"]);
  const base = git(repo, ["rev-parse", "HEAD"]);
  if (withOrigin) {
    const bare = join(dir, "origin.git");
    mkdirSync(bare, { recursive: true });
    git(bare, ["init", "--bare", "-b", "main"]);
    git(repo, ["remote", "add", "origin", "https://github.com/org/demo.git"]);
    git(repo, ["push", bare, "HEAD:refs/heads/main"]);
    git(repo, ["update-ref", "refs/remotes/origin/main", base]);
    git(repo, ["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main"]);
  }
  git(repo, ["checkout", "-b", "feat"]);
  writeFileSync(join(repo, "feat.txt"), "feature change\n");
  git(repo, ["add", "feat.txt"]);
  git(repo, ["commit", "-m", "feat"]);
  const head = git(repo, ["rev-parse", "HEAD"]);

  const unmigrated = buildLedger(base, head);
  const migrated = unmigrated.replaceAll('"old-demo"', '"demo"');
  const env: Record<string, string> = {
    TMPDIR: process.env.TMPDIR ?? "/tmp",
    PYTHONDONTWRITEBYTECODE: "1",
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    AO_HOST_ID: "0123456789abcdef0123456789abcdef",
    T3CODE_THREAD_ID: "t-1",
    GIT_CONFIG_NOSYSTEM: "1",
  };
  return { dir, repo, base, head, env, unmigrated, migrated };
}

function makeSandbox(fx: Fixture, label: string, body: string): Sandbox {
  const home = join(fx.dir, label, "home");
  const configDir = join(home, ".config/agent-orchestration");
  mkdirSync(configDir, { recursive: true });
  const assetsPath = join(configDir, "assets.yaml");
  writeFileSync(assetsPath, ASSETS);
  const ledger = join(configDir, "ledger.jsonl");
  writeFileSync(ledger, body);
  return { home, assetsPath, ledger, env: { ...fx.env, HOME: home } };
}

function runPy(fx: Fixture, command: string, args: readonly string[], sandbox: Sandbox): CmdOutput {
  const res = spawnSync("python3", [ORCH, command, ...args], {
    cwd: fx.repo,
    encoding: "utf8",
    env: sandbox.env,
  });
  assert.equal(res.error, undefined, `python3 ${command} failed to spawn: ${res.error}`);
  return { exitCode: res.status ?? -1, stdout: res.stdout, stderr: res.stderr };
}

function runTsRaw(fx: Fixture, command: string, args: readonly string[], sandbox: Sandbox) {
  if (command === "select") {
    const res = runSelect(args, {
      cwd: fx.repo,
      assetsPath: sandbox.assetsPath,
      repoRoot: fx.repo,
      env: sandbox.env,
    });
    return res.kind === "handled"
      ? {
          status: "handled" as const,
          exitCode: res.exitCode,
          stdout: res.stdout,
          stderr: res.stderr,
        }
      : { status: "defer" as const, reason: res.reason };
  }
  const result =
    command === "history" || command === "ledger-check"
      ? runLedgerCommand(command, args, {
          cwd: fx.repo,
          assetsPath: sandbox.assetsPath,
          env: sandbox.env,
        })
      : command === "review-round"
        ? runReviewRoundCommand(args, { cwd: fx.repo, env: sandbox.env, home: sandbox.home })
        : landCheckCmd(args, { cwd: fx.repo, env: sandbox.env });
  return result;
}

const SELECTION_ID = pythonRegex(String.raw`--selection [0-9a-f]{32}\b`, "g");
const RUN_ID = pythonRegex(String.raw`run_id=[0-9a-f]{32}\b`, "g");

function normalize(text: string, fx: Fixture, sandbox: Sandbox): string {
  return text
    .replaceAll(sandbox.ledger, "<LEDGER>")
    .replaceAll(sandbox.home, "<HOME>")
    .replaceAll(fx.dir, "<DIR>")
    .replaceAll(SELECTION_ID, "--selection <ID>")
    .replaceAll(RUN_ID, "run_id=<ID>");
}

function normOut(out: CmdOutput, fx: Fixture, sandbox: Sandbox): CmdOutput {
  return {
    exitCode: out.exitCode,
    stdout: normalize(out.stdout, fx, sandbox),
    stderr: normalize(out.stderr, fx, sandbox),
  };
}

function assertReaderParity(
  fx: Fixture,
  command: string,
  args: readonly string[],
  expect?: (out: CmdOutput) => void,
): void {
  const tsA = makeSandbox(fx, `${command}-ts-a`, fx.unmigrated);
  const tsB = makeSandbox(fx, `${command}-ts-b`, fx.migrated);
  const pyA = makeSandbox(fx, `${command}-py-a`, fx.unmigrated);
  const pyB = makeSandbox(fx, `${command}-py-b`, fx.migrated);

  const rawTsA = runTsRaw(fx, command, args, tsA);
  const rawTsB = runTsRaw(fx, command, args, tsB);
  assert.equal(
    rawTsA.status,
    "handled",
    `${command} unmigrated deferred: ${JSON.stringify(rawTsA)}`,
  );
  assert.equal(rawTsB.status, "handled", `${command} migrated deferred: ${JSON.stringify(rawTsB)}`);

  const nTsA = normOut(rawTsA, fx, tsA);
  const nTsB = normOut(rawTsB, fx, tsB);
  const nPyA = normOut(runPy(fx, command, args, pyA), fx, pyA);
  const nPyB = normOut(runPy(fx, command, args, pyB), fx, pyB);

  if (expect) expect(nTsA);
  assert.deepEqual(nTsA, nPyA, `${command} unmigrated TS vs Python mismatch`);
  assert.deepEqual(nTsB, nPyB, `${command} migrated TS vs Python mismatch`);
  assert.deepEqual(nTsA, nTsB, `${command} unmigrated vs migrated TS mismatch`);
}

void test("repo_aliases read-time parity across all 5 TS readers", async (t) => {
  const fx = makeFixture();
  try {
    await t.test("history resolves --repo alias identically to migrated and Python", () => {
      assertReaderParity(fx, "history", ["--gates", "--repo", "old-demo"], (out) => {
        assert.equal(out.exitCode, 0, `history failed: ${out.stdout}\n${out.stderr}`);
        assert.ok(out.stdout.includes("holds 1"), `missing gate hold: ${out.stdout}`);
      });
    });

    await t.test("ledger-check matches unmigrated, migrated, and Python", () => {
      assertReaderParity(fx, "ledger-check", ["--repo", "demo", "--now", NOW], (out) => {
        assert.equal(out.exitCode, 0, `ledger-check failed: ${out.stdout}\n${out.stderr}`);
      });
    });

    await t.test("land-check reads unmigrated old-demo review-round identically", () => {
      const landFx = makeFixture(true);
      try {
        assertReaderParity(
          landFx,
          "land-check",
          [
            "--ref",
            "item-4",
            "--risk",
            "low",
            "--repo-dir",
            landFx.repo,
            "--base",
            landFx.base,
            "--head",
            landFx.head,
          ],
          (out) => {
            assert.equal(out.exitCode, 0, `land-check failed: ${out.stdout}\n${out.stderr}`);
          },
        );
      } finally {
        rmSync(landFx.dir, { recursive: true, force: true });
      }
    });

    await t.test("review-round reads unmigrated old-demo review-round identically", () => {
      assertReaderParity(
        fx,
        "review-round",
        [
          "--ref",
          "item-4",
          "--repo-dir",
          fx.repo,
          "--base",
          fx.base,
          "--head",
          fx.head,
          "--reviewer",
          "codex:gpt-6-2-sol@high",
          "--implementer",
          "claude-opus-5-5",
          "--result",
          "clean",
          "--evidence",
          "diff-ok",
          "--run-id",
          "rev-5",
          "--now",
          NOW,
        ],
        (out) => {
          assert.equal(out.exitCode, 0, `review-round failed: ${out.stdout}\n${out.stderr}`);
          assert.ok(out.stdout.includes("round: 2/3 for item-4"), out.stdout);
        },
      );
    });

    await t.test("select matches on other-ref old-demo rows", () => {
      assertReaderParity(
        fx,
        "select",
        [
          "--available",
          "claude:claude-opus-5-5,codex:gpt-6-2-sol",
          "--complexity",
          "standard",
          "--risk",
          "low",
          "--role",
          "reviewer",
          "--implementer",
          "gpt-6-2-sol",
          "--ref",
          "item-5",
          "--run-id",
          "auto",
        ],
        (out) => {
          assert.equal(out.exitCode, 0, `select failed: ${out.stdout}\n${out.stderr}`);
        },
      );
    });

    await t.test("select same-ref old-demo review-round row defers to Python cleanly", () => {
      const args = [
        "--available",
        "claude:claude-opus-5-5,codex:gpt-6-2-sol",
        "--complexity",
        "standard",
        "--risk",
        "low",
        "--role",
        "reviewer",
        "--implementer",
        "gpt-6-2-sol",
        "--ref",
        "item-4",
        "--run-id",
        "auto",
      ];
      const tsA = makeSandbox(fx, "select-same-ts-a", fx.unmigrated);
      const tsB = makeSandbox(fx, "select-same-ts-b", fx.migrated);
      const pyA = makeSandbox(fx, "select-same-py-a", fx.unmigrated);
      const pyB = makeSandbox(fx, "select-same-py-b", fx.migrated);

      const rawTsA = runTsRaw(fx, "select", args, tsA);
      const rawTsB = runTsRaw(fx, "select", args, tsB);
      // verdict-state.ts compares row.repo literally without resolving repo_aliases, so TS
      // defers to Python on unmigrated same-ref rows while handling migrated rows natively.
      assert.deepEqual(rawTsA, { status: "defer", reason: "other rows name the pull request" });
      assert.equal(rawTsB.status, "handled");

      const nTsB = normOut(rawTsB, fx, tsB);
      const nPyA = normOut(runPy(fx, "select", args, pyA), fx, pyA);
      const nPyB = normOut(runPy(fx, "select", args, pyB), fx, pyB);
      assert.equal(nPyA.exitCode, 0);
      assert.deepEqual(nPyA, nPyB, "Python select unmigrated vs migrated mismatch");
      assert.deepEqual(nTsB, nPyB, "TS migrated vs Python select mismatch");
    });
  } finally {
    rmSync(fx.dir, { recursive: true, force: true });
  }
});
