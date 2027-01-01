import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import test from "node:test";

import { bwrapWorks } from "./box.ts";
import { MINIMAL_ASSETS, runCases, type TwinCase } from "./cases.ts";

const BROKEN_PY = `import os, sys
cmd = sys.argv[1]
if cmd == "pass-case":
    print("valid")
elif cmd == "hold-case":
    print("held reason", file=sys.stderr)
    sys.exit(3)
elif cmd == "defer-case":
    sys.exit(1)
elif cmd == "forge-case":
    os.system("gh api graphql >/dev/null 2>&1 || true")
    print("checked")
elif cmd == "ledger-case":
    p = os.path.expanduser("~/.config/agent-orchestration/ledger.jsonl")
    open(p, "a").write('{"event":"complete","idempotency_key":"' + "a"*32 + '"}\\n')
    print("logged")
elif cmd == "ledger2-case":
    p = os.path.expanduser("~/.config/agent-orchestration/ledger.jsonl")
    row = '{"event":"complete","idempotency_key":"' + "a"*32 + '"}\\n'
    open(p, "a").write(row + row)
    print("logged2")
`;

const BROKEN_CANDIDATE = `import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
const cmd = process.argv[2];
const mode = process.env.BROKEN_MODE ?? "ok";
const cfg = join(process.env.HOME, ".config/agent-orchestration");
if (cmd === "pass-case") {
  if (mode === "lose-defer") {
    process.stderr.write("error: regressed\\naction: this orch pass-case call is not ported to the engine; rerun with AO_ALLOW_PYTHON unset\\n");
    process.exit(1);
  }
  if (mode === "lose-retry") {
    const marker = join(process.env.TMPDIR, "seen");
    if (existsSync(marker)) process.exit(1);
    writeFileSync(marker, "1");
  }
  process.stdout.write("valid\\n");
} else if (cmd === "hold-case") {
  if (mode === "false-pass") {
    process.stdout.write("accepted\\n");
    process.exit(0);
  }
  process.stderr.write("held reason\\n");
  process.exit(3);
} else if (cmd === "defer-case") {
  if (mode === "defer-wrote-file") writeFileSync(join(cfg, "leak.txt"), "bad\\n");
  if (mode === "defer-wrote-ledger") appendFileSync(join(cfg, "ledger.jsonl"), '{"event":"bad"}\\n');
  if (mode === "defer-called-forge") {
    try { execFileSync("gh", ["pr", "merge"]); } catch {}
  }
  process.stderr.write("error: unported\\naction: this orch defer-case call is not ported to the engine; rerun with AO_ALLOW_PYTHON unset\\n");
  process.exit(1);
} else if (cmd === "forge-case") {
  if (mode !== "skip-forge") {
    try { execFileSync("gh", ["api", "graphql"]); } catch {}
  }
  process.stdout.write("checked\\n");
} else if (cmd === "ledger-case") {
  const lp = join(cfg, "ledger.jsonl");
  const marker = join(process.env.TMPDIR, "seen-ledger");
  const row = mode === "reorder-keys"
    ? '{"idempotency_key":"' + "b".repeat(32) + '","event":"complete"}\\n'
    : mode === "zero-key"
      ? '{"event":"complete","idempotency_key":"' + "0".repeat(32) + '"}\\n'
      : '{"event":"' + (mode === "bad-ledger" ? "wrong" : "complete") + '","idempotency_key":"' + "b".repeat(32) + '"}\\n';
  const retry = existsSync(marker);
  if (mode === "rewrite-existing" || (mode === "rewrite-retry" && retry)) {
    writeFileSync(lp, readFileSync(lp, "utf8").replace("seed", "SEED") + row);
  } else {
    writeFileSync(marker, "1");
    const extra = mode === "blank-line" || (mode === "blank-line-retry" && retry) ? "\\n" : "";
    const out = mode === "no-newline" || (mode === "no-newline-retry" && retry) ? row.slice(0, -1) : row + extra;
    appendFileSync(lp, out);
  }
  process.stdout.write("logged\\n");
} else if (cmd === "ledger2-case") {
  const lp = join(cfg, "ledger.jsonl");
  const marker = join(process.env.TMPDIR, "seen-ledger2");
  const row = '{"event":"complete","idempotency_key":"' + "b".repeat(32) + '"}\\n';
  const retry = existsSync(marker);
  writeFileSync(marker, "1");
  const mid = mode === "blank-between" || (mode === "blank-between-retry" && retry) ? "\\n" : "";
  appendFileSync(lp, row + mid + row);
  process.stdout.write("logged2\\n");
}
`;

const BASE_SCRIPT = `const cmd = process.argv[2];
if (cmd === "pass-case") process.stdout.write("valid\\n");
else if (cmd === "hold-case") {
  if (process.env.BASE_INHERITED_DEFECT === "1") process.exit(0);
  process.stderr.write("held reason\\n");
  process.exit(3);
} else if (cmd === "defer-case") {
  process.stderr.write("error: unported\\naction: this orch defer-case call is not ported to the engine; rerun with AO_ALLOW_PYTHON unset\\n");
  process.exit(1);
} else process.exit(0);
`;

void test("smoke rows pass end-to-end across Python, base, and candidate", () => {
  if (!bwrapWorks()) return;
  const done = spawnSync(
    process.execPath,
    [join(import.meta.dirname, "cases.ts"), "--rows", "tooling/parity/twin/rows/smoke.ts"],
    { cwd: join(import.meta.dirname, "../../.."), encoding: "utf8", timeout: 100_000 },
  );
  assert.equal(done.status, 0, done.stderr);
  assert.equal(done.stderr, "");
  assert.match(done.stdout, /twin cases: 6 passed, 0 failed/u);
});

const passCase: TwinCase = {
  name: "pass-case",
  expected: "pass",
  argv: ["pass-case"],
  setup: { config: { "assets.yaml": MINIMAL_ASSETS } },
};
const holdCase: TwinCase = {
  name: "hold-case",
  expected: "hold",
  argv: ["hold-case"],
  setup: { config: { "assets.yaml": MINIMAL_ASSETS } },
};
const deferCase: TwinCase = {
  name: "defer-case",
  expected: "defer",
  argv: ["defer-case"],
  setup: { config: { "assets.yaml": MINIMAL_ASSETS } },
};
const forgeCase: TwinCase = {
  name: "forge-case",
  expected: "pass",
  argv: ["forge-case"],
  setup: { config: { "assets.yaml": MINIMAL_ASSETS } },
};
const ledgerCase: TwinCase = {
  name: "ledger-case",
  expected: "pass",
  argv: ["ledger-case"],
  setup: { config: { "assets.yaml": MINIMAL_ASSETS, "ledger.jsonl": '{"event":"seed"}\n' } },
};
const ledger2Case: TwinCase = {
  name: "ledger2-case",
  expected: "pass",
  argv: ["ledger2-case"],
  setup: { config: { "assets.yaml": MINIMAL_ASSETS, "ledger.jsonl": '{"event":"seed"}\n' } },
};
const gitCase: TwinCase = {
  name: "git-case",
  expected: "pass",
  argv: ["pass-case"],
  setup: { git: true, config: { "assets.yaml": MINIMAL_ASSETS } },
};

function withBrokenFixture(
  fn: (
    runOne: (
      row: TwinCase,
      candEnv: Record<string, string>,
      baseEnv?: Record<string, string>,
    ) => ReturnType<typeof runCases>[number] | undefined,
  ) => void,
): void {
  const top = mkdtempSync(join(tmpdir(), "ao-twin-broken-"));
  try {
    const [py, cand, base, rowsFile] = [
      join(top, "py.py"),
      join(top, "cand.mjs"),
      join(top, "base.mjs"),
      join(top, "rows.ts"),
    ];
    writeFileSync(py, BROKEN_PY);
    writeFileSync(cand, BROKEN_CANDIDATE);
    writeFileSync(base, BASE_SCRIPT);
    chmodSync(py, 0o755);
    fn(
      (row, candEnv, baseEnv = {}) =>
        runCases([row], {
          base: "HEAD",
          orch: py,
          baseEngine: { command: [process.execPath, base], env: baseEnv, ro: [top] },
          candidate: { command: [process.execPath, cand], env: candEnv, ro: [top] },
          rowsLabel: rowsFile,
        })[0],
    );
  } finally {
    rmSync(top, { recursive: true, force: true });
  }
}

void test("broken candidate fixture fires valid-answer-lost and false-pass conditions", () => {
  if (!bwrapWorks()) return;
  withBrokenFixture((runOne) => {
    const lost = runOne(passCase, { BROKEN_MODE: "lose-defer" });
    assert.match(lost?.failure ?? "", /valid answer lost: base and Python answered/u);
    assert.match(lost?.reproduce ?? "", /--case pass-case/u);
    assert.match(
      runOne(passCase, { BROKEN_MODE: "lose-retry" })?.failure ?? "",
      /^retry: valid answer lost/u,
    );
    assert.match(runOne(forgeCase, { BROKEN_MODE: "skip-forge" })?.failure ?? "", /forge calls/u);
    const falsePass = runOne(
      holdCase,
      { BROKEN_MODE: "false-pass" },
      { BASE_INHERITED_DEFECT: "1" },
    );
    assert.match(
      falsePass?.failure ?? "",
      /candidate accepted \(exit 0\) what Python holds \(exit 3\)/u,
    );
    assert.equal(
      runOne(holdCase, { BROKEN_MODE: "ok" }, { BASE_INHERITED_DEFECT: "1" })?.failure,
      undefined,
    );
  });
});

void test("broken candidate fixture catches ledger prefix, key, and key-order diffs and isolates git", () => {
  if (!bwrapWorks()) return;
  withBrokenFixture((runOne) => {
    assert.match(runOne(ledgerCase, { BROKEN_MODE: "bad-ledger" })?.failure ?? "", /ledger rows/u);
    assert.match(
      runOne(ledgerCase, { BROKEN_MODE: "reorder-keys" })?.failure ?? "",
      /ledger rows/u,
    );
    assert.match(
      runOne(ledgerCase, { BROKEN_MODE: "zero-key" })?.failure ?? "",
      /invalid idempotency_key/u,
    );
    assert.match(
      runOne(ledgerCase, { BROKEN_MODE: "rewrite-existing" })?.failure ?? "",
      /existing ledger rows modified/u,
    );
    assert.match(
      runOne(ledgerCase, { BROKEN_MODE: "rewrite-retry" })?.failure ?? "",
      /^retry: .*existing ledger rows modified/u,
    );
    for (const [c, m, re] of [
      [ledgerCase, "blank-line", /ledger rows/u],
      [ledgerCase, "blank-line-retry", /^retry: .*ledger rows/u],
      [ledger2Case, "blank-between", /ledger rows/u],
      [ledger2Case, "blank-between-retry", /^retry: .*ledger rows/u],
      [ledgerCase, "no-newline", /ledger rows/u],
      [ledgerCase, "no-newline-retry", /^retry: .*ledger rows/u],
    ] as const)
      assert.match(runOne(c, { BROKEN_MODE: m })?.failure ?? "", re, m);
    const saved = {
      GIT_DIR: process.env.GIT_DIR,
      GIT_WORK_TREE: process.env.GIT_WORK_TREE,
      GIT_CONFIG_GLOBAL: process.env.GIT_CONFIG_GLOBAL,
    };
    process.env.GIT_DIR = "/nonexistent/git-dir";
    process.env.GIT_WORK_TREE = "/nonexistent/work-tree";
    process.env.GIT_CONFIG_GLOBAL = "/nonexistent/gitconfig";
    try {
      assert.equal(runOne(gitCase, { BROKEN_MODE: "ok" })?.failure, undefined);
    } finally {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });
});

void test("CLI prints actionable errors for bad rows file and unknown --case", () => {
  const cwd = join(import.meta.dirname, "../../..");
  const badRows = spawnSync(
    process.execPath,
    [join(import.meta.dirname, "cases.ts"), "--rows", "tooling/parity/twin/rows/missing.ts"],
    { cwd, encoding: "utf8", timeout: 20_000 },
  );
  assert.equal(badRows.status, 2);
  assert.match(badRows.stderr, /^error: cannot load .*missing\.ts; action:/u);
  assert.doesNotMatch(badRows.stderr, /UnhandledPromiseRejection|\n\s+at /u);

  const badCase = spawnSync(
    process.execPath,
    [
      join(import.meta.dirname, "cases.ts"),
      "--rows",
      "tooling/parity/twin/rows/smoke.ts",
      "--case",
      "no-such-case",
    ],
    { cwd, encoding: "utf8", timeout: 20_000 },
  );
  assert.equal(badCase.status, 2);
  assert.match(badCase.stderr, /^error: no matching cases selected; action:/u);
  assert.doesNotMatch(badCase.stderr, /UnhandledPromiseRejection|\n\s+at /u);
});

void test("broken candidate fixture fires deferral-wrote condition across file, ledger, and forge", () => {
  if (!bwrapWorks()) return;
  withBrokenFixture((runOne) => {
    assert.match(
      runOne(deferCase, { BROKEN_MODE: "defer-wrote-file" })?.failure ?? "",
      /deferral wrote: files=config\/leak\.txt/u,
    );
    assert.match(
      runOne(deferCase, { BROKEN_MODE: "defer-wrote-ledger" })?.failure ?? "",
      /deferral wrote: .*ledger=\+1/u,
    );
    assert.match(
      runOne(deferCase, { BROKEN_MODE: "defer-called-forge" })?.failure ?? "",
      /deferral wrote: forge=1/u,
    );
  });
});
