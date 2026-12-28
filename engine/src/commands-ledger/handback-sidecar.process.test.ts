import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { runLedgerMutation } from "../commands/ledger/entry.ts";

// `handback --report --receipt` on a configured host: a present sidecar records natively, every
// other sidecar path defers before the first write.
const orch = new URL("../../../skills/agent-orchestration/scripts/orch.py", import.meta.url)
  .pathname;
const assets =
  "providers:\n  - id: openai\npreferences:\n  ledger:\n    repo_aliases:\n      legacy: proj\n";
const receipt = (head: string | null) =>
  JSON.stringify({
    STATUS: "BLOCKED",
    PR: null,
    HEAD: head,
    CHECKS: "passed",
    OBSTACLES: ["need input"],
    VERIFICATION: [],
    SUMMARY: "blocked",
  });
const VALID_BLOCKED_RECEIPT = receipt(null);

function sandbox(report: string) {
  const dir = mkdtempSync(join(tmpdir(), "handback-sidecar-"));
  const home = join(dir, "home");
  const work = join(dir, "work");
  mkdirSync(home);
  mkdirSync(work);
  const env = {
    PATH: process.env.PATH,
    HOME: home,
    AGENT_ORCHESTRATION_ASSETS: join(home, "assets.yaml"),
    LANG: "C.UTF-8",
    PYTHONDONTWRITEBYTECODE: "1",
  };
  execFileSync("git", ["init", "-q"], { cwd: work, env });
  execFileSync("git", ["remote", "add", "origin", "git@github.com:o/proj.git"], { cwd: work, env });
  writeFileSync(join(work, "r.md"), report);
  writeFileSync(env.AGENT_ORCHESTRATION_ASSETS, assets);
  const inputs = {
    cwd: work,
    assetsPath: env.AGENT_ORCHESTRATION_ASSETS,
    env,
    skillVersion: "0.0.0",
  };
  return { dir, home, work, env, inputs };
}

await test("a mismatched sidecar is recorded once on a configured host, as Python does", () => {
  const box = sandbox(`STATUS: BLOCKED\n\n\`\`\`orch-receipt\n${VALID_BLOCKED_RECEIPT}\n\`\`\`\n`);
  try {
    writeFileSync(
      join(box.work, "sidecar.json"),
      receipt("0123456789abcdef0123456789abcdef01234567"),
    );
    const args = ["--ref", "task-1", "--report", "r.md", "--receipt", "sidecar.json"];
    const actual = runLedgerMutation("handback", args, box.inputs);
    const expected = spawnSync("python3", ["-I", orch, "handback", ...args], {
      cwd: box.work,
      env: box.env,
      encoding: "utf8",
    });
    assert.equal(actual.status, "handled", JSON.stringify(actual));
    assert.deepEqual(
      [actual.exitCode, actual.stdout, actual.stderr],
      [expected.status, expected.stdout, expected.stderr],
    );
    assert.equal(actual.exitCode, 1);
    // Python finds the port's row under its own dedup keys and appends none.
    const rows = readFileSync(join(box.home, "ledger.jsonl"), "utf8").trim().split("\n");
    assert.equal(rows.length, 1, rows.join("\n"));
  } finally {
    rmSync(box.dir, { recursive: true, force: true });
  }
});

for (const [name, sidecar] of [
  ["an empty sidecar path", ""],
  ["a home sidecar path", "~/sidecar.json"],
  ["a literal tilde sidecar", "~sidecar.json"],
  ["a missing sidecar", "none.json"],
  ["a directory sidecar", "."],
] as const) {
  await test(`a configured host defers ${name} before any write`, () => {
    const box = sandbox("STATUS: BLOCKED\n");
    try {
      writeFileSync(join(box.work, "~sidecar.json"), VALID_BLOCKED_RECEIPT);
      const args = ["--ref", "task-1", "--report", "r.md", "--receipt", sidecar];
      const result = runLedgerMutation("handback", args, box.inputs);
      assert.equal(result.status, "defer", JSON.stringify(result));
      assert.deepEqual(readdirSync(box.home), ["assets.yaml"]);
    } finally {
      rmSync(box.dir, { recursive: true, force: true });
    }
  });
}

const blocked = `STATUS: BLOCKED\n\n\`\`\`orch-receipt\n${VALID_BLOCKED_RECEIPT}\n\`\`\`\n`;
const intake = ["--ref", "task-1", "--report", "r.md"];
const withSidecar = [...intake, "--receipt", "sidecar.json"];

/** Runs one intake that must defer, and lists everything it left under the assets folder. */
function deferred(
  prepare: (box: ReturnType<typeof sandbox>) => void,
  args: readonly string[] = withSidecar,
  report = blocked,
): { reason: string; left: string[] } {
  const box = sandbox(report);
  try {
    writeFileSync(join(box.work, "sidecar.json"), VALID_BLOCKED_RECEIPT);
    prepare(box);
    const result = runLedgerMutation("handback", args, box.inputs);
    assert.equal(result.status, "defer", JSON.stringify(result));
    const left = readdirSync(box.home, { recursive: true, encoding: "utf8" }).toSorted();
    return { reason: result.reason, left };
  } finally {
    rmSync(box.dir, { recursive: true, force: true });
  }
}

for (const flag of ["--receipt", "--report"] as const) {
  await test(`a blank ${flag} path defers before any write`, () => {
    const args = flag === "--receipt" ? [...intake, flag, "  "] : ["--ref", "task-1", flag, "  "];
    const { left } = deferred((box) => {
      if (flag === "--receipt") writeFileSync(join(box.work, "  "), VALID_BLOCKED_RECEIPT);
    }, args);
    assert.deepEqual(left, ["assets.yaml"]);
  });
}

await test("a shared receipt folder defers before the lock or any archive", () => {
  const { left } = deferred((box) => {
    const receipts = join(box.home, "ledger.jsonl.receipts");
    mkdirSync(receipts);
    chmodSync(receipts, 0o755);
  });
  assert.deepEqual(left, ["assets.yaml", "ledger.jsonl.receipts"]);
});

await test("an unsafe archived sidecar defers before the lock or the report archive", () => {
  const name = createHash("sha256").update(VALID_BLOCKED_RECEIPT).digest("hex");
  const { left } = deferred((box) => {
    const receipts = join(box.home, "ledger.jsonl.receipts");
    mkdirSync(receipts, { mode: 0o700 });
    writeFileSync(join(receipts, name), VALID_BLOCKED_RECEIPT);
    chmodSync(join(receipts, name), 0o644);
  });
  assert.deepEqual(left, [
    "assets.yaml",
    "ledger.jsonl.receipts",
    join("ledger.jsonl.receipts", name),
  ]);
});

await test("a receipt only the preview can see defers before the lock", () => {
  const report = "\uFEFF```orch-receipt\n{}\n```\n";
  const { left } = deferred(() => {}, intake, report);
  assert.deepEqual(left, ["assets.yaml"]);
});

const pinned = `${assets}  runtime:\n    engine: hybrid\n`;
for (const [name, configure] of [
  ["AO_ENGINE=ts", (box) => Object.assign(box.env, { AO_ENGINE: "ts" })],
  ["a pinned hybrid engine", (box) => writeFileSync(box.inputs.assetsPath, pinned)],
] as const satisfies readonly (readonly [string, (box: ReturnType<typeof sandbox>) => unknown])[]) {
  await test(`intake defers under ${name}, where Python builds the ledger projection`, () => {
    const { left, reason } = deferred(configure);
    assert.ok(reason.includes("ledger projection"), reason);
    assert.deepEqual(left, ["assets.yaml"]);
  });
}

await test("a hybrid engine without the ledger index records natively", () => {
  const box = sandbox(blocked);
  try {
    Object.assign(box.env, { AO_ENGINE: "hybrid", AO_LEDGER_INDEX: "0" });
    const result = runLedgerMutation("handback", intake, box.inputs);
    assert.equal(result.status, "handled", JSON.stringify(result));
  } finally {
    rmSync(box.dir, { recursive: true, force: true });
  }
});

await test("the action line quotes a shell-sensitive ref as Python does", () => {
  const box = sandbox(blocked);
  try {
    const args = ["--ref", "#123", "--report", "r.md"];
    const actual = runLedgerMutation("handback", args, box.inputs);
    const expected = spawnSync("python3", ["-I", orch, "handback", ...args], {
      cwd: box.work,
      env: box.env,
      encoding: "utf8",
    });
    assert.equal(actual.status, "handled", JSON.stringify(actual));
    assert.deepEqual(
      [actual.exitCode, actual.stdout, actual.stderr],
      [expected.status, expected.stdout, expected.stderr],
    );
    assert.ok(actual.stdout.includes("--ref '#123' "), actual.stdout);
  } finally {
    rmSync(box.dir, { recursive: true, force: true });
  }
});

await test("a failure after the ledger lock never falls back to Python", () => {
  const box = sandbox(blocked);
  const receipts = join(box.home, "ledger.jsonl.receipts");
  // The new receipt folder loses its search bit, so archiving fails under the lock.
  const umask = process.umask(0o100);
  try {
    const result = runLedgerMutation("handback", intake, box.inputs);
    assert.equal(result.status, "handled", JSON.stringify(result));
    assert.equal(result.exitCode, 1);
    assert.equal(result.stdout, "");
    const [error = "", action = "", ...rest] = result.stderr.split("\n");
    assert.ok(error.startsWith("error: receipt intake failed"), result.stderr);
    assert.ok(action.startsWith("action: inspect "), result.stderr);
    assert.deepEqual(rest, [""]);
  } finally {
    process.umask(umask);
    chmodSync(receipts, 0o700);
    rmSync(box.dir, { recursive: true, force: true });
  }
});
