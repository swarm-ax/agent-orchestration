import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { runLedgerMutation } from "../commands/ledger/entry.ts";
import { skillVersion } from "../commands/ledger/harness.process.test.ts";
import { pythonRegex } from "../parity/regex.ts";
import { tree } from "../slice-router/host-shape/tree.ts";

const root = new URL("../../../", import.meta.url).pathname;
const orch =
  process.env.AO_REPORT_TEST_ORACLE ?? join(root, "skills/agent-orchestration/scripts/orch.py");
const oracleVersion =
  process.env.AO_REPORT_TEST_ORACLE === undefined
    ? skillVersion
    : (pythonRegex(String.raw`^ {2}version: "([0-9]+\.[0-9]+\.[0-9]+)"`, "m").exec(
        readFileSync(join(orch, "../../SKILL.md"), "utf8"),
      )?.[1] ?? "unknown");
const launcher = join(root, "engine/dist/bin/ao-engine.mjs");
const tsEntry = join(root, "engine/src/native.ts");

type FixtureOpts = {
  workName?: string;
  useGit?: boolean;
  origin?: string;
  files?: Record<string, string>;
  home?: Record<string, string | Buffer>;
  setup?: (box: { home: string; work: string; ledger: string }) => (() => void) | undefined;
};

type Box = {
  base: string;
  home: string;
  work: string;
  ledger: string;
  env: Record<string, string>;
};

function withFixture(opts: FixtureOpts, fn: (box: Box) => void): void {
  const base = mkdtempSync(join(tmpdir(), "report-o10-"));
  const home = join(base, "home");
  const work = join(base, opts.workName ?? "work");
  mkdirSync(home, { recursive: true });
  mkdirSync(work, { recursive: true });
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? "",
    HOME: home,
    AGENT_ORCHESTRATION_ASSETS: join(home, "assets.yaml"),
    AO_HOST_ID: "0123456789abcdef0123456789abcdef",
    ...(process.env.TZ !== undefined ? { TZ: process.env.TZ } : {}),
    LANG: "C.UTF-8",
    PYTHONDONTWRITEBYTECODE: "1",
  };
  if (opts.useGit !== false) {
    spawnSync("git", ["init", "-q"], { cwd: work, env });
    if (opts.origin !== "") {
      spawnSync("git", ["remote", "add", "origin", opts.origin ?? "git@github.com:o/proj.git"], {
        cwd: work,
        env,
      });
    }
  }
  for (const [rel, body] of Object.entries(opts.files ?? {})) {
    const dest = join(work, rel);
    mkdirSync(join(dest, ".."), { recursive: true });
    writeFileSync(dest, body);
  }
  for (const [rel, body] of Object.entries(opts.home ?? {})) {
    const dest = join(home, rel);
    mkdirSync(join(dest, ".."), { recursive: true });
    writeFileSync(dest, body);
  }
  const box: Box = { base, home, work, ledger: join(home, "ledger.jsonl"), env };
  const cleanup = opts.setup?.(box);
  try {
    fn(box);
  } finally {
    cleanup?.();
    rmSync(base, { recursive: true, force: true });
  }
}

function runNative(box: Box, args: readonly string[]) {
  return runLedgerMutation("report", args, {
    cwd: box.work,
    assetsPath: box.env.AGENT_ORCHESTRATION_ASSETS ?? "",
    env: box.env,
    skillVersion: oracleVersion,
  });
}

function runPython(box: Box, args: readonly string[]) {
  return spawnSync("python3", ["-I", orch, "report", ...args], {
    cwd: box.work,
    env: box.env,
    encoding: "utf8",
  });
}

function lastRow(ledger: string): Record<string, unknown> {
  const lines = readFileSync(ledger, "utf8").trimEnd().split("\n").filter(Boolean);
  return JSON.parse(lines.at(-1) ?? "{}") as Record<string, unknown>;
}

function normalizeRow(row: Record<string, unknown>): Record<string, unknown> {
  const { ts: _ts, idempotency_key: _key, ...rest } = row;
  return rest;
}

function ledgerSnapshot(home: string): Record<string, Buffer> {
  const out: Record<string, Buffer> = {};
  for (const name of readdirSync(home).sort()) {
    if (!name.startsWith("ledger.jsonl")) continue;
    if (
      name.endsWith(".write.lock.sqlite") ||
      name.endsWith(".write.lock.sqlite-shm") ||
      name.endsWith(".write.lock.sqlite-wal")
    )
      continue;
    if (name.endsWith(".reports.lock")) continue;
    try {
      out[name] = readFileSync(join(home, name));
    } catch {
      out[name] = Buffer.from("<unreadable>");
    }
  }
  return out;
}

function compareLedgerSnapshots(
  label: string,
  tsSnap: Record<string, Buffer>,
  pySnap: Record<string, Buffer>,
): void {
  const keys = Array.from(new Set([...Object.keys(tsSnap), ...Object.keys(pySnap)])).sort();
  assert.deepEqual(
    Object.keys(tsSnap).sort(),
    Object.keys(pySnap).sort(),
    `${label}: ledger files`,
  );
  for (const key of keys) {
    const a = tsSnap[key] ?? Buffer.alloc(0);
    const b = pySnap[key] ?? Buffer.alloc(0);
    if (key === "ledger.jsonl") {
      const aLines = a.toString("utf8").split("\n").filter(Boolean);
      const bLines = b.toString("utf8").split("\n").filter(Boolean);
      assert.equal(aLines.length, bLines.length, `${label}: row count`);
      for (let i = 0; i < aLines.length; i += 1) {
        assert.deepEqual(
          normalizeRow(JSON.parse(aLines[i] ?? "{}") as Record<string, unknown>),
          normalizeRow(JSON.parse(bLines[i] ?? "{}") as Record<string, unknown>),
          `${label}: row ${i}`,
        );
      }
    } else {
      assert.ok(a.equals(b), `${label}: ${key} bytes differ`);
    }
  }
}

await test("NP-3: a backslash in an origin path identifies its final repository component", () => {
  const args = ["--event", "ev1", "--kind", "ack"];
  const opts = { origin: "git@forge.example:team\\omega.git", workName: "work" };
  let python!: ReturnType<typeof runPython>;
  let pythonRow!: Record<string, unknown>;
  withFixture(opts, (box) => {
    python = runPython(box, args);
    pythonRow = normalizeRow(lastRow(box.ledger));
  });
  withFixture(opts, (box) => {
    const native = runNative(box, args);
    assert.equal(native.status, "handled", JSON.stringify(native));
    assert.equal(native.exitCode, 0);
    assert.equal(native.stdout, "action: none\n");
    assert.deepEqual(
      [native.exitCode, native.stdout, native.stderr],
      [python.status, python.stdout, python.stderr],
    );
    assert.equal(lastRow(box.ledger).repo, "omega");
    assert.deepEqual(normalizeRow(lastRow(box.ledger)), pythonRow);
  });
});

await test("O10: invalid Owner-language and Report-acks policy values fall back cleanly", () => {
  withFixture(
    {
      files: {
        ".agents/orchestration.md":
          "# Orchestration policy\n\n- Repo-name: orchard\n- Owner-language: not_a_lang!\n",
      },
      home: { "assets.yaml": "preferences: {}\n" },
    },
    (box) => {
      const actual = runNative(box, ["--event", "e1", "--kind", "update"]);
      assert.equal(actual.status, "handled", JSON.stringify(actual));
      assert.equal(actual.exitCode, 0);
      assert.equal(
        actual.stdout,
        "action: report once in the owner's message language; then run orch.py board --mine '<your-thread-id>'\n",
      );
      assert.equal(actual.stderr, "");
    },
  );
  withFixture(
    {
      files: {
        ".agents/orchestration.md":
          "# Orchestration policy\n\n- Repo-name: orchard\n- Owner-language: 123_bad\n",
      },
      home: { "assets.yaml": "preferences: {owner_language: es}\n" },
    },
    (box) => {
      const actual = runNative(box, ["--event", "e1", "--kind", "update"]);
      assert.equal(actual.status, "handled", JSON.stringify(actual));
      assert.equal(
        actual.stdout,
        "action: report once in es; then run orch.py board --mine '<your-thread-id>'\n",
      );
    },
  );
  withFixture(
    {
      files: {
        ".agents/orchestration.md":
          "# Orchestration policy\n\n- Repo-name: orchard\n- Report-acks: maybe\n",
      },
      home: { "assets.yaml": "preferences: {}\n" },
    },
    (box) => {
      const actual = runNative(box, ["--event", "e1", "--kind", "ack"]);
      assert.equal(actual.status, "handled", JSON.stringify(actual));
      assert.equal(actual.stdout, "action: none\n");
      assert.equal(lastRow(box.ledger).silent, true);
    },
  );
  withFixture(
    {
      files: {
        ".agents/orchestration.md":
          "# Orchestration policy\n\n- Repo-name: orchard\n- Report-acks: maybe\n",
      },
      home: { "assets.yaml": "preferences: {report_acks: true}\n" },
    },
    (box) => {
      const actual = runNative(box, ["--event", "e1", "--kind", "ack"]);
      assert.equal(actual.status, "handled", JSON.stringify(actual));
      assert.equal(actual.stdout, "action: report once in the owner's message language\n");
      assert.equal(lastRow(box.ledger).silent, false);
    },
  );
  withFixture(
    {
      files: {
        ".agents/orchestration.md":
          "# Orchestration policy\n\n- Repo-name: orchard\n- Unknown-policy-key: bogus\n- Owner-language: de\n- Report-acks: true\n",
      },
      home: { "assets.yaml": "preferences: {}\n" },
    },
    (box) => {
      const actual = runNative(box, ["--event", "e1", "--kind", "ack"]);
      assert.equal(actual.status, "handled", JSON.stringify(actual));
      assert.equal(actual.stdout, "action: report once in de\n");
    },
  );
});

await test("O10: checkout policy without assets applies Repo-name, Owner-language and Report-acks", () => {
  withFixture(
    {
      files: {
        "AGENTS.md":
          "## Orchestration\n- Repo-name: custom\n- Report-acks: true\n- Owner-language: fr\n",
      },
    },
    (box) => {
      const actual = runNative(box, ["--event", "e1", "--kind", "ack"]);
      assert.equal(actual.status, "handled", JSON.stringify(actual));
      assert.equal(actual.exitCode, 0);
      assert.equal(actual.stdout, "action: report once in fr\n");
      const row = lastRow(box.ledger);
      assert.equal(row.repo, "custom");
      assert.equal(row.silent, false);
    },
  );
});

const origins: Array<[string, string, string]> = [
  ["ordinary URL", "https://forge.example/org/%6fmega.git", "omega"],
  ["query", "https://forge.example/org/omega.git?view=1", "omega"],
  ["relative path", "../mirrors/omega.git", "omega"],
  ["absolute path", "/mirrors/omega.git", "omega"],
  ["file URL", "file:///mirrors/omega.git", "omega"],
  ["scp colon", "git@forge.example:team:omega.git", "team:omega"],
  ["file authority with no path", "file://omega.git", "work"],
  ["file drive with vertical bar", "file:///C|/", "C|"],
  ["file drive with colon", "file:///C:/..", "work"],
  ["extra leading slashes", "https://////omega.git", "omega"],
  ["IPv6", "ssh://git@[::1]/org/omega.git", "omega"],
  ["invalid bracket syntax", "ssh://git@[bad]/org/omega.git", "work"],
  ["invalid WHATWG URL", "https://forge.example:bad/org/omega.git", "omega"],
  ["backslash in authority", "https://forge.example\\omega.git", "work"],
  ["backslash in URL path", "https://forge.example/org\\omega.git", "omega"],
  ["escaped separators", "https://forge.example/x%2Fy%5Comega.git", "omega"],
  ["repeated separators", "https://forge.example/org//omega.git", "omega"],
  ["literal dot segment", "https://forge.example/org/a/../b.git", "b"],
  ["escaped dot segment", "https://forge.example/org/omega/x/%2e%2e", "omega"],
  ["unicode origin", "https://forge.example/org/méga.git", "méga"],
  ["unicode escape", "https://forge.example/org/m%C3%A9ga.git", "méga"],
  ["malformed percent escape", "https://forge.example/org/om%ZZega.git", "om%ZZega"],
  ["invalid escaped UTF-8", "https://forge.example/org/om%FFega.git", "om�ega"],
  ["embedded tab", "https://forge.example/om\tega.git", "omega"],
  ["non-dot escaped slash", "ssh://forge.example/org/x%2Fy/..", "x"],
];

function assertNativeAck(box: Box, repo: string) {
  const actual = runNative(box, ["--event", "ev1", "--kind", "ack"]);
  assert.deepEqual(actual, {
    status: "handled",
    exitCode: 0,
    stdout: "action: none\n",
    stderr: "",
  });
  const row = lastRow(box.ledger);
  assert.equal(row.repo, repo);
  assert.equal((row.ref_identity as Record<string, unknown>).namespace, repo);
  return normalizeRow(row);
}

for (const [name, origin, repo] of origins) {
  await test(`NP-3 origin: ${name}`, () => {
    const opts = { origin, workName: "work" };
    let row!: Record<string, unknown>;
    withFixture(opts, (box) => {
      row = assertNativeAck(box, repo);
    });
    if (process.env.AO_ALLOW_PYTHON !== "0") {
      withFixture(opts, (box) => {
        const py = runPython(box, ["--event", "ev1", "--kind", "ack"]);
        assert.deepEqual([py.status, py.stdout, py.stderr], [0, "action: none\n", ""]);
        assert.deepEqual(normalizeRow(lastRow(box.ledger)), row);
      });
    }
  });
}

for (const [name, opts] of [
  ["policy", { files: { ".agents/orchestration.md": "- Repo-name: méga\n" } }],
  ["directory", { workName: "méga", useGit: false }],
] satisfies [string, FixtureOpts][]) {
  await test(`NP-3 unicode repo: ${name}`, () => {
    let row!: Record<string, unknown>;
    withFixture(opts, (box) => {
      row = assertNativeAck(box, "méga");
    });
    if (process.env.AO_ALLOW_PYTHON !== "0") {
      withFixture(opts, (box) => {
        const py = runPython(box, ["--event", "ev1", "--kind", "ack"]);
        assert.deepEqual([py.status, py.stdout, py.stderr], [0, "action: none\n", ""]);
        assert.deepEqual(normalizeRow(lastRow(box.ledger)), row);
      });
    }
  });
}

await test("NP-3: the CLI reports an IPv6 origin with Python disabled", () => {
  withFixture({ origin: "ssh://git@[::1]/org/omega.git" }, (box) => {
    const run = spawnSync(
      process.execPath,
      [tsEntry, "report", "--event", "ev1", "--kind", "ack"],
      {
        cwd: box.work,
        env: { ...box.env, AO_ENGINE: "ts", AO_ALLOW_PYTHON: "0" },
        encoding: "utf8",
      },
    );
    assert.deepEqual([run.status, run.stdout, run.stderr], [0, "action: none\n", ""]);
    assert.equal(lastRow(box.ledger).repo, "omega");
  });
});

await test("NP-3: the CLI refuses an unsafe report lock with Python disabled", () => {
  withFixture(
    {
      setup: (box) => {
        symlinkSync("missing", `${box.ledger}.reports.lock`);
        return undefined;
      },
    },
    (box) => {
      const before = tree(box.base);
      const run = spawnSync(
        process.execPath,
        [tsEntry, "report", "--event", "ev1", "--kind", "ack"],
        {
          cwd: box.work,
          env: { ...box.env, AO_ENGINE: "ts", AO_ALLOW_PYTHON: "0" },
          encoding: "utf8",
        },
      );
      assert.deepEqual(
        [run.status, run.stdout, run.stderr],
        [
          1,
          "error: the report lock is unsafe or not writable\naction: restore ledger access to record this reporting event\n",
          "",
        ],
      );
      assert.deepEqual(tree(box.base), before);
    },
  );
});

await test("O10 R2: declared and derived repo names match Python validation", () => {
  // Declared Repo-name starting with underscore.
  withFixture(
    {
      origin: "https://forge.example/org/alpha.git",
      files: { ".agents/orchestration.md": "# Policy\n\n- Repo-name: _service\n" },
    },
    (box) => {
      const actual = runNative(box, ["--event", "ev1", "--kind", "ack"]);
      assert.equal(actual.status, "handled", JSON.stringify(actual));
      assert.equal(actual.exitCode, 0);
      const row = lastRow(box.ledger);
      assert.equal(row.repo, "_service");
      assert.equal((row.ref_identity as Record<string, unknown>).namespace, "_service");
    },
  );
  // Directory name with space when no git.
  withFixture({ useGit: false, workName: "unusual repo" }, (box) => {
    const actual = runNative(box, ["--event", "ev1", "--kind", "ack"]);
    assert.equal(actual.status, "handled", JSON.stringify(actual));
    assert.equal(actual.exitCode, 0);
    assert.equal(lastRow(box.ledger).repo, "unusual repo");
  });
  // Uppercase UNKNOWN is not suspicious in Python.
  withFixture({ origin: "git@forge.example:org/UNKNOWN.git", workName: "work" }, (box) => {
    const actual = runNative(box, ["--event", "ev1", "--kind", "ack"]);
    assert.equal(actual.status, "handled", JSON.stringify(actual));
    assert.equal(actual.exitCode, 0);
    assert.equal(lastRow(box.ledger).repo, "UNKNOWN");
  });
});

const largePolicyPrefix = `# ${"x".repeat(1024 * 1024)}\n`;
for (const [file, policy, repo] of [
  ["AGENTS.md", "", "proj"],
  ["AGENTS.md", "## Orchestration\n- Repo-name: large-agents\n", "large-agents"],
  [".agents/orchestration.md", "- Repo-name: large-policy\n", "large-policy"],
] as const) {
  await test(`NP-3: oversized ${file} records under ${repo}`, () => {
    const opts = { files: { [file]: largePolicyPrefix + policy } };
    let expected: Record<string, unknown> | undefined;
    if (process.env.AO_ALLOW_PYTHON !== "0") {
      withFixture(opts, (box) => {
        const py = runPython(box, ["--event", "ev1", "--kind", "ack"]);
        assert.deepEqual([py.status, py.stdout, py.stderr], [0, "action: none\n", ""]);
        expected = normalizeRow(lastRow(box.ledger));
      });
    }
    withFixture(opts, (box) => {
      const actual = assertNativeAck(box, repo);
      if (expected !== undefined) assert.deepEqual(actual, expected);
    });
  });
}

await test("NP-3: unreadable policy (directory or chmod 0) fails closed without writing", () => {
  withFixture(
    {
      setup: (box) => {
        mkdirSync(join(box.work, ".agents/orchestration.md"), { recursive: true });
        return undefined;
      },
    },
    (box) => {
      const actual = runNative(box, ["--event", "ev1", "--kind", "ack"]);
      assert.deepEqual(actual, {
        status: "handled",
        exitCode: 1,
        stdout:
          "error: cannot read the repository policy\naction: restore access to the repository policy and rerun report\n",
        stderr: "",
      });
      assert.deepEqual(readdirSync(box.home), []);
      if (process.env.AO_ALLOW_PYTHON !== "0") {
        const py = runPython(box, ["--event", "ev1", "--kind", "ack"]);
        assert.equal(py.status, 1, py.stdout + py.stderr);
        assert.deepEqual(readdirSync(box.home), []);
      }
    },
  );
  withFixture(
    {
      files: { ".agents/orchestration.md": "- Repo-name: x\n" },
      setup: (box) => {
        const policyPath = join(box.work, ".agents/orchestration.md");
        chmodSync(policyPath, 0);
        return () => chmodSync(policyPath, 0o600);
      },
    },
    (box) => {
      const actual = runNative(box, ["--event", "ev1", "--kind", "ack"]);
      assert.deepEqual(actual, {
        status: "handled",
        exitCode: 1,
        stdout:
          "error: cannot read the repository policy\naction: restore access to the repository policy and rerun report\n",
        stderr: "",
      });
      assert.deepEqual(readdirSync(box.home), []);
      if (process.env.AO_ALLOW_PYTHON !== "0") {
        const py = runPython(box, ["--event", "ev1", "--kind", "ack"]);
        assert.equal(py.status, 1, py.stdout + py.stderr);
        assert.deepEqual(readdirSync(box.home), []);
      }
    },
  );
});

await test("O10 R4: duplicate scan stops immediately before later segments or malformed lines", () => {
  const index = JSON.stringify({ version: 1, through: "0000000000000002", sources: {} });
  withFixture(
    {
      files: { ".agents/orchestration.md": "# Policy\n\n- Repo-name: alpha\n" },
      home: {
        "assets.yaml": "preferences: {}\n",
        "ledger.jsonl": "",
        "ledger.jsonl.rollup": index,
        "ledger.jsonl.rollup-0000000000000002": '{"event":"report","repo":"alpha","ref":"ev1"}\n',
      },
      setup: (box) => {
        symlinkSync(
          join(box.home, "missing-target"),
          join(box.home, "ledger.jsonl.archive-0000000000000003"),
        );
        return undefined;
      },
    },
    (box) => {
      const actual = runNative(box, ["--event", "ev1", "--kind", "ack"]);
      assert.equal(actual.status, "handled", JSON.stringify(actual));
      assert.equal(actual.exitCode, 0);
      assert.equal(actual.stdout, "action: none\n");
    },
  );
  withFixture(
    {
      files: { ".agents/orchestration.md": "# Policy\n\n- Repo-name: alpha\n" },
      home: {
        "assets.yaml": "preferences: {}\n",
        "ledger.jsonl": "",
        "ledger.jsonl.rollup": index,
        "ledger.jsonl.rollup-0000000000000002":
          '{"event":"report","repo":"alpha","ref":"ev1"}\n{malformed\n',
      },
    },
    (box) => {
      const actual = runNative(box, ["--event", "ev1", "--kind", "ack"]);
      assert.equal(actual.status, "handled", JSON.stringify(actual));
      assert.equal(actual.exitCode, 0);
      assert.equal(actual.stdout, "action: none\n");
    },
  );
});

await test("O10 R5: rollup symlink, invalid UTF-8, and bare CR defer before write", () => {
  const index = JSON.stringify({ version: 1, through: "0000000000000002", sources: {} });
  // Relative symlink to regular file.
  withFixture(
    {
      files: { ".agents/orchestration.md": "# Policy\n\n- Repo-name: alpha\n" },
      home: {
        "assets.yaml": "preferences: {}\n",
        "ledger.jsonl": "",
        "ledger.jsonl.rollup": index,
        "target.jsonl": '{"event":"report","repo":"alpha","ref":"ev1"}\n',
      },
      setup: (box) => {
        symlinkSync("target.jsonl", join(box.home, "ledger.jsonl.rollup-0000000000000002"));
        return undefined;
      },
    },
    (box) => {
      const actual = runNative(box, ["--event", "ev1", "--kind", "ack"]);
      assert.equal(actual.status, "defer", JSON.stringify(actual));
      assert.equal(actual.reason, "symlink ledger segment needs Python");
      assert.equal(existsSync(`${box.ledger}.reports.lock`), false);
    },
  );
  // Invalid UTF-8 bytes defer pre-write so Python's block decoder decides the outcome.
  const paddingRows = Array.from(
    { length: 400 },
    (_, i) => `{"event":"report","repo":"other","ref":"pad-${i}"}\n`,
  ).join("");
  const badUtf8Cases: Array<[string, Record<string, string | Buffer>]> = [
    [
      "standalone ff 0a",
      {
        "assets.yaml": "preferences: {}\n",
        "ledger.jsonl": "",
        "ledger.jsonl.rollup": index,
        "ledger.jsonl.rollup-0000000000000002": Buffer.from([0xff, 0x0a]),
      },
    ],
    [
      "dup + ff tail (no LF)",
      {
        "assets.yaml": "preferences: {}\n",
        "ledger.jsonl": "",
        "ledger.jsonl.rollup": index,
        "ledger.jsonl.rollup-0000000000000002": Buffer.concat([
          Buffer.from('{"event":"report","repo":"proj","ref":"ev1"}\n'),
          Buffer.from([0xff]),
        ]),
      },
    ],
    [
      "dup + ff 0a tail (with LF)",
      {
        "assets.yaml": "preferences: {}\n",
        "ledger.jsonl": "",
        "ledger.jsonl.rollup": index,
        "ledger.jsonl.rollup-0000000000000002": Buffer.concat([
          Buffer.from('{"event":"report","repo":"proj","ref":"ev1"}\n'),
          Buffer.from([0xff, 0x0a]),
        ]),
      },
    ],
    [
      "dup + incomplete c3 tail (no LF)",
      {
        "assets.yaml": "preferences: {}\n",
        "ledger.jsonl": "",
        "ledger.jsonl.rollup": index,
        "ledger.jsonl.rollup-0000000000000002": Buffer.concat([
          Buffer.from('{"event":"report","repo":"proj","ref":"ev1"}\n'),
          Buffer.from([0xc3]),
        ]),
      },
    ],
    [
      "dup + 400 rows (~19 KiB) + ff 0a in rollup",
      {
        "assets.yaml": "preferences: {}\n",
        "ledger.jsonl": "",
        "ledger.jsonl.rollup": index,
        "ledger.jsonl.rollup-0000000000000002": Buffer.concat([
          Buffer.from('{"event":"report","repo":"proj","ref":"ev1"}\n' + paddingRows),
          Buffer.from([0xff, 0x0a]),
        ]),
      },
    ],
    [
      "dup + 400 rows (~19 KiB) + ff 0a in archive-3",
      {
        "assets.yaml": "preferences: {}\n",
        "ledger.jsonl": "",
        "ledger.jsonl.rollup": index,
        "ledger.jsonl.rollup-0000000000000002": "",
        "ledger.jsonl.archive-0000000000000003": Buffer.concat([
          Buffer.from('{"event":"report","repo":"proj","ref":"ev1"}\n' + paddingRows),
          Buffer.from([0xff, 0x0a]),
        ]),
      },
    ],
    [
      "dup + 400 rows (~19 KiB) + ff 0a in active ledger with index",
      {
        "assets.yaml": "preferences: {}\n",
        "ledger.jsonl": Buffer.concat([
          Buffer.from('{"event":"report","repo":"proj","ref":"ev1"}\n' + paddingRows),
          Buffer.from([0xff, 0x0a]),
        ]),
        "ledger.jsonl.rollup": index,
        "ledger.jsonl.rollup-0000000000000002": "",
      },
    ],
  ];
  for (const [label, home] of badUtf8Cases) {
    withFixture({ origin: "git@github.com:o/proj.git", home }, (box) => {
      const actual = runNative(box, ["--event", "ev1", "--kind", "update"]);
      assert.equal(actual.status, "defer", `${label}: ${JSON.stringify(actual)}`);
      assert.equal(actual.reason, "the ledger is not UTF-8", label);
      assert.equal(existsSync(`${box.ledger}.reports.lock`), false, label);
    });
  }
  // CR-terminated duplicate line.
  withFixture(
    {
      files: { ".agents/orchestration.md": "# Policy\n\n- Repo-name: alpha\n" },
      home: {
        "assets.yaml": "preferences: {}\n",
        "ledger.jsonl": "",
        "ledger.jsonl.rollup": index,
        "ledger.jsonl.rollup-0000000000000002": Buffer.from(
          '{"event":"report","repo":"alpha","ref":"ev1"}\r',
        ),
      },
    },
    (box) => {
      const actual = runNative(box, ["--event", "ev1", "--kind", "ack"]);
      assert.equal(actual.status, "defer", JSON.stringify(actual));
      assert.equal(actual.reason, "ledger has carriage returns");
      assert.equal(existsSync(`${box.ledger}.reports.lock`), false);
    },
  );
});

await test("O10 R6: rollup index enforces ASCII-only and defers on boolean version", () => {
  // Non-ASCII UTF-8 byte in index -> exit 1 restore ledger access.
  withFixture(
    {
      files: { ".agents/orchestration.md": "# Policy\n\n- Repo-name: alpha\n" },
      home: {
        "assets.yaml": "preferences: {}\n",
        "ledger.jsonl": "",
        "ledger.jsonl.rollup": Buffer.from(
          '{"version":1,"through":"0000000000000002","sources":{"é":0}}',
          "utf8",
        ),
        "ledger.jsonl.rollup-0000000000000002": '{"event":"report","repo":"alpha","ref":"ev1"}\n',
      },
    },
    (box) => {
      const actual = runNative(box, ["--event", "ev1", "--kind", "ack"]);
      assert.equal(actual.status, "handled", JSON.stringify(actual));
      assert.equal(actual.exitCode, 1);
      assert.equal(actual.stdout, "action: restore ledger access to record this reporting event\n");
    },
  );
  // `"version":true` -> defer before write.
  withFixture(
    {
      files: { ".agents/orchestration.md": "# Policy\n\n- Repo-name: alpha\n" },
      home: {
        "assets.yaml": "preferences: {}\n",
        "ledger.jsonl": "",
        "ledger.jsonl.rollup": '{"version":true,"through":"0000000000000002","sources":{}}',
        "ledger.jsonl.rollup-0000000000000002": '{"event":"report","repo":"alpha","ref":"ev1"}\n',
      },
    },
    (box) => {
      const actual = runNative(box, ["--event", "ev1", "--kind", "ack"]);
      assert.equal(actual.status, "defer", JSON.stringify(actual));
      assert.equal(actual.reason, "rollup index version needs Python");
      assert.equal(existsSync(`${box.ledger}.reports.lock`), false);
    },
  );
  // Invalid `through` and `sources` types -> exit 1 restore ledger access.
  for (const bad of [
    '{"version":1,"through":123,"sources":{}}',
    '{"version":1,"through":"0000000000000002","sources":[]}',
  ]) {
    withFixture(
      {
        files: { ".agents/orchestration.md": "# Policy\n\n- Repo-name: alpha\n" },
        home: {
          "assets.yaml": "preferences: {}\n",
          "ledger.jsonl": "",
          "ledger.jsonl.rollup": bad,
        },
      },
      (box) => {
        const actual = runNative(box, ["--event", "ev1", "--kind", "ack"]);
        assert.equal(actual.status, "handled", `${bad}: ${JSON.stringify(actual)}`);
        assert.equal(actual.exitCode, 1, bad);
        assert.equal(
          actual.stdout,
          "action: restore ledger access to record this reporting event\n",
          bad,
        );
      },
    );
  }
  // Round-2 R6: NaN, Infinity, big integer (>15 digits), deep nesting (>50) defer pre-write.
  const exoticIndexes: Array<[string, string]> = [
    ["NaN", '{"version":1,"through":"0000000000000002","sources":{},"x":NaN}'],
    ["Infinity", '{"version":1,"through":"0000000000000002","sources":{"a":Infinity}}'],
    [
      "5000-digit integer",
      `{"version":1,"through":"0000000000000002","sources":{},"x":${"9".repeat(5000)}}`,
    ],
    [
      "100000 nested arrays",
      `{"version":1,"through":"0000000000000002","sources":{},"x":${"[".repeat(100000)}${"]".repeat(100000)}}`,
    ],
  ];
  for (const [label, body] of exoticIndexes) {
    withFixture(
      {
        files: { ".agents/orchestration.md": "# Policy\n\n- Repo-name: alpha\n" },
        home: {
          "assets.yaml": "preferences: {}\n",
          "ledger.jsonl": "",
          "ledger.jsonl.rollup": body,
          "ledger.jsonl.rollup-0000000000000002": '{"event":"report","repo":"alpha","ref":"ev1"}\n',
        },
      },
      (box) => {
        const actual = runNative(box, ["--event", "ev1", "--kind", "ack"]);
        assert.equal(actual.status, "defer", `${label}: ${JSON.stringify(actual)}`);
        assert.equal(existsSync(`${box.ledger}.reports.lock`), false, label);
      },
    );
  }
});

await test("O10 R7: pending rotation with rollup defers cleanly before creating any lock", () => {
  const prior = '{"event":"report","repo":"alpha","ref":"prior"}\n';
  const index = JSON.stringify({ version: 1, through: "0000000000000002", sources: {} });
  const cases: Array<[string, Record<string, string>]> = [
    [
      "indexed rollup",
      {
        "assets.yaml": "preferences: {ledger: {rotate_bytes: 35}}\n",
        "ledger.jsonl": prior,
        "ledger.jsonl.rollup": index,
        "ledger.jsonl.rollup-0000000000000002": "",
      },
    ],
    [
      "orphan rollup",
      {
        "assets.yaml": "preferences: {ledger: {rotate_bytes: 35}}\n",
        "ledger.jsonl": prior,
        "ledger.jsonl.rollup-0000000000000002": "",
      },
    ],
  ];
  for (const [label, home] of cases) {
    withFixture(
      { files: { ".agents/orchestration.md": "# Policy\n\n- Repo-name: alpha\n" }, home },
      (box) => {
        const actual = runNative(box, ["--event", "ev1", "--kind", "update"]);
        assert.equal(actual.status, "defer", `${label}: ${JSON.stringify(actual)}`);
        assert.equal(actual.reason, "rotated ledger needs rotation in Python", label);
        assert.equal(existsSync(`${box.ledger}.reports.lock`), false, `${label}: no .reports.lock`);
        assert.equal(
          existsSync(`${box.ledger}.write.lock.sqlite`),
          false,
          `${label}: no .write.lock.sqlite`,
        );
        assert.equal(readFileSync(box.ledger, "utf8"), prior, `${label}: active ledger intact`);
      },
    );
  }
  // End-to-end CLI with AO_ENGINE=ts falls back to Python, rotates to .archive-0000000000000003.
  if (process.env.AO_ALLOW_PYTHON !== "0") {
    withFixture(
      {
        files: { ".agents/orchestration.md": "# Policy\n\n- Repo-name: alpha\n" },
        home: cases[0]?.[1] ?? {},
      },
      (box) => {
        const cli = spawnSync(
          process.execPath,
          [
            existsSync(launcher) ? launcher : tsEntry,
            "report",
            "--event",
            "ev1",
            "--kind",
            "update",
          ],
          {
            cwd: box.work,
            env: { ...box.env, AO_ENGINE: "ts" },
            encoding: "utf8",
          },
        );
        assert.equal(cli.status, 0, cli.stdout + cli.stderr);
        assert.equal(existsSync(`${box.ledger}.archive-0000000000000003`), true);
        assert.equal(readFileSync(`${box.ledger}.archive-0000000000000003`, "utf8"), prior);
        assert.equal(lastRow(box.ledger).ref, "ev1");
      },
    );
  }
});

await test("O10: valid rollup index suppresses duplicates in rollup and later archives", () => {
  const index = JSON.stringify({
    version: 1,
    through: "0000000000000001",
    sources: { ".archive-0000000000000001": [1, 1, 1, 1] },
  });
  withFixture(
    {
      files: { ".agents/orchestration.md": "# Policy\n\n- Repo-name: orchard\n" },
      home: {
        "assets.yaml": "preferences: {}\n",
        "ledger.jsonl": "",
        "ledger.jsonl.rollup": index,
        "ledger.jsonl.rollup-0000000000000001":
          '{"event":"report","repo":"orchard","ref":"ev-1"}\n',
        "ledger.jsonl.archive-0000000000000001":
          '{"event":"report","repo":"orchard","ref":"ev-old"}\n',
        "ledger.jsonl.archive-0000000000000002":
          '{"event":"report","repo":"orchard","ref":"ev-2"}\n',
      },
    },
    (box) => {
      const dup1 = runNative(box, ["--event", "ev-1", "--kind", "update"]);
      assert.equal(dup1.status, "handled");
      assert.equal(dup1.stdout, "action: none\n");
      const dup2 = runNative(box, ["--event", "ev-2", "--kind", "update"]);
      assert.equal(dup2.status, "handled");
      assert.equal(dup2.stdout, "action: none\n");
      const oldEvent = runNative(box, ["--event", "ev-old", "--kind", "update"]);
      assert.equal(oldEvent.status, "handled");
      assert.equal(oldEvent.exitCode, 0);
      assert.equal(lastRow(box.ledger).ref, "ev-old");
    },
  );
});

await test("O10: orphan rollup without index is ignored and corrupt index exits 1", () => {
  withFixture(
    {
      files: { ".agents/orchestration.md": "# Policy\n\n- Repo-name: orchard\n" },
      home: {
        "assets.yaml": "preferences: {}\n",
        "ledger.jsonl": '{"event":"report","repo":"orchard","ref":"ev-1"}\n',
        "ledger.jsonl.rollup-0000000000000001": "",
      },
    },
    (box) => {
      const actual = runNative(box, ["--event", "ev-1", "--kind", "ack"]);
      assert.equal(actual.status, "handled");
      assert.equal(actual.exitCode, 0);
      assert.equal(actual.stdout, "action: none\n");
    },
  );
  withFixture(
    {
      files: { ".agents/orchestration.md": "# Policy\n\n- Repo-name: orchard\n" },
      home: {
        "assets.yaml": "preferences: {}\n",
        "ledger.jsonl": "",
        "ledger.jsonl.rollup": "{bad",
      },
    },
    (box) => {
      const actual = runNative(box, ["--event", "ev-1", "--kind", "ack"]);
      assert.equal(actual.status, "handled");
      assert.equal(actual.exitCode, 1);
      assert.equal(actual.stdout, "action: restore ledger access to record this reporting event\n");
    },
  );
});

await test("O10: repo resolution handles suspicious origin, non-git dir, and unresolvable dir", () => {
  withFixture({ origin: "git@github.com:o/wt-123.git", workName: "myrepo" }, (box) => {
    const actual = runNative(box, ["--event", "e1", "--kind", "ack"]);
    assert.equal(actual.status, "handled");
    assert.equal(lastRow(box.ledger).repo, "myrepo");
  });
  withFixture({ useGit: false, workName: "plaindir" }, (box) => {
    const actual = runNative(box, ["--event", "e1", "--kind", "ack"]);
    assert.equal(actual.status, "handled");
    assert.equal(lastRow(box.ledger).repo, "plaindir");
  });
  withFixture({ origin: "git@github.com:o/wt-123.git", workName: "wt-123" }, (box) => {
    const actual = runNative(box, ["--event", "e1", "--kind", "ack"]);
    assert.equal(actual.status, "handled");
    assert.equal(actual.exitCode, 1);
    assert.equal(
      actual.stdout,
      "action: pass a valid --event ID and a checkout with a canonical repo name\n",
    );
    assert.equal(existsSync(box.ledger), false);
  });
});

if (process.env.AO_ALLOW_PYTHON !== "0") {
  await test("O10 differential vs live Python (stdout, stderr, exit, row identities, ledger & index bytes)", () => {
    const cases: Array<[string, FixtureOpts, string[]]> = [
      [
        "invalid Owner-language",
        {
          files: {
            ".agents/orchestration.md":
              "# Policy\n\n- Repo-name: orchard\n- Owner-language: not_a_lang!\n",
          },
          home: { "assets.yaml": "preferences: {}\n" },
        },
        ["--event", "e1", "--kind", "update"],
      ],
      [
        "invalid Report-acks (no asset pref)",
        {
          files: {
            ".agents/orchestration.md": "# Policy\n\n- Repo-name: orchard\n- Report-acks: maybe\n",
          },
          home: { "assets.yaml": "preferences: {}\n" },
        },
        ["--event", "e1", "--kind", "ack"],
      ],
      [
        "invalid Report-acks (asset pref true)",
        {
          files: {
            ".agents/orchestration.md": "# Policy\n\n- Repo-name: orchard\n- Report-acks: maybe\n",
          },
          home: { "assets.yaml": "preferences: {report_acks: true}\n" },
        },
        ["--event", "e1", "--kind", "ack"],
      ],
      [
        "policy without assets",
        { files: { "AGENTS.md": "## Orchestration\n- Report-acks: true\n- Owner-language: fr\n" } },
        ["--event", "e1", "--kind", "ack"],
      ],
      [
        "policy with unrelated error",
        {
          files: {
            ".agents/orchestration.md":
              "# Policy\n\n- Repo-name: orchard\n- Unknown-policy-key: x\n- Owner-language: de\n",
          },
          home: { "assets.yaml": "preferences: {}\n" },
        },
        ["--event", "e1", "--kind", "update"],
      ],
      [
        "R1 percent-escaped origin",
        { origin: "https://forge.example/org/%6fmega.git", workName: "work" },
        ["--event", "ev1", "--kind", "ack"],
      ],
      [
        "R1 origin with query",
        { origin: "https://forge.example/org/omega.git?view=1", workName: "work" },
        ["--event", "ev1", "--kind", "ack"],
      ],
      [
        "R1 relative path origin",
        { origin: "../mirrors/omega.git", workName: "work" },
        ["--event", "ev1", "--kind", "ack"],
      ],
      [
        "R1 absolute path origin",
        { origin: "/mirrors/omega.git", workName: "work" },
        ["--event", "ev1", "--kind", "ack"],
      ],
      [
        "R1 file:// origin",
        { origin: "file:///mirrors/omega.git", workName: "work" },
        ["--event", "ev1", "--kind", "ack"],
      ],
      [
        "R1 lazy scp team:omega.git",
        { origin: "git@forge.example:team:omega.git", workName: "work" },
        ["--event", "ev1", "--kind", "ack"],
      ],
      [
        "R1 lazy scp team:omega",
        { origin: "forge.example:team:omega", workName: "work" },
        ["--event", "ev1", "--kind", "ack"],
      ],
      [
        "R2 underscore Repo-name",
        {
          origin: "https://forge.example/org/alpha.git",
          files: { ".agents/orchestration.md": "# Policy\n\n- Repo-name: _service\n" },
        },
        ["--event", "ev1", "--kind", "ack"],
      ],
      [
        "R2 dir with space no git",
        { useGit: false, workName: "unusual repo" },
        ["--event", "ev1", "--kind", "ack"],
      ],
      [
        "R2 uppercase UNKNOWN origin",
        { origin: "git@forge.example:org/UNKNOWN.git", workName: "work" },
        ["--event", "ev1", "--kind", "ack"],
      ],
      [
        "R4 duplicate stops before broken symlink",
        {
          files: { ".agents/orchestration.md": "# Policy\n\n- Repo-name: alpha\n" },
          home: {
            "assets.yaml": "preferences: {}\n",
            "ledger.jsonl": "",
            "ledger.jsonl.rollup": JSON.stringify({
              version: 1,
              through: "0000000000000002",
              sources: {},
            }),
            "ledger.jsonl.rollup-0000000000000002":
              '{"event":"report","repo":"alpha","ref":"ev1"}\n',
          },
          setup: (box) => {
            symlinkSync(
              join(box.home, "missing"),
              join(box.home, "ledger.jsonl.archive-0000000000000003"),
            );
            return undefined;
          },
        },
        ["--event", "ev1", "--kind", "ack"],
      ],
      [
        "R6 non-ASCII rollup index",
        {
          files: { ".agents/orchestration.md": "# Policy\n\n- Repo-name: alpha\n" },
          home: {
            "assets.yaml": "preferences: {}\n",
            "ledger.jsonl": "",
            "ledger.jsonl.rollup": Buffer.from(
              '{"version":1,"through":"0000000000000002","sources":{"é":0}}',
              "utf8",
            ),
            "ledger.jsonl.rollup-0000000000000002":
              '{"event":"report","repo":"alpha","ref":"ev1"}\n',
          },
        },
        ["--event", "ev1", "--kind", "ack"],
      ],
      [
        "rollup valid dup",
        {
          files: { ".agents/orchestration.md": "# Policy\n\n- Repo-name: orchard\n" },
          home: {
            "assets.yaml": "preferences: {}\n",
            "ledger.jsonl": "",
            "ledger.jsonl.rollup": JSON.stringify({
              version: 1,
              through: "0000000000000001",
              sources: { ".archive-0000000000000001": [1, 1, 1, 1] },
            }),
            "ledger.jsonl.rollup-0000000000000001":
              '{"event":"report","repo":"orchard","ref":"ev-1"}\n',
          },
        },
        ["--event", "ev-1", "--kind", "update"],
      ],
      [
        "rollup orphan",
        {
          files: { ".agents/orchestration.md": "# Policy\n\n- Repo-name: orchard\n" },
          home: {
            "assets.yaml": "preferences: {}\n",
            "ledger.jsonl": "",
            "ledger.jsonl.rollup-0000000000000001":
              '{"event":"report","repo":"orchard","ref":"ev-1"}\n',
          },
        },
        ["--event", "ev-1", "--kind", "ack"],
      ],
      [
        "rollup corrupt index",
        {
          files: { ".agents/orchestration.md": "# Policy\n\n- Repo-name: orchard\n" },
          home: {
            "assets.yaml": "preferences: {}\n",
            "ledger.jsonl": "",
            "ledger.jsonl.rollup": "{bad",
          },
        },
        ["--event", "ev-1", "--kind", "ack"],
      ],
      [
        "suspicious origin fallback",
        { origin: "git@github.com:o/wt-123.git", workName: "myrepo" },
        ["--event", "e1", "--kind", "ack"],
      ],
      [
        "non-git dir fallback",
        { useGit: false, workName: "plaindir" },
        ["--event", "e1", "--kind", "ack"],
      ],
      [
        "suspicious origin and dir",
        { origin: "git@github.com:o/wt-123.git", workName: "wt-123" },
        ["--event", "e1", "--kind", "ack"],
      ],
    ];
    for (const [label, opts, args] of cases) {
      let pyRes!: ReturnType<typeof runPython>;
      let tsRes!: ReturnType<typeof runNative>;
      let pySnap!: Record<string, Buffer>;
      let tsSnap!: Record<string, Buffer>;
      withFixture(opts, (box) => {
        pyRes = runPython(box, args);
        pySnap = ledgerSnapshot(box.home);
      });
      withFixture(opts, (box) => {
        tsRes = runNative(box, args);
        tsSnap = ledgerSnapshot(box.home);
      });
      assert.equal(tsRes.status, "handled", `${label}: ${JSON.stringify(tsRes)}`);
      assert.deepEqual(
        [tsRes.exitCode, tsRes.stdout, tsRes.stderr],
        [pyRes.status, pyRes.stdout, pyRes.stderr],
        label,
      );
      compareLedgerSnapshots(label, tsSnap, pySnap);
    }
    const deferIndex = JSON.stringify({ version: 1, through: "0000000000000002", sources: {} });
    const padding = Array.from(
      { length: 400 },
      (_, i) => `{"event":"report","repo":"other","ref":"pad-${i}"}\n`,
    ).join("");
    const deferCases: Array<[string, FixtureOpts, string[]]> = [
      [
        "R5 dup + c3 tail (no LF)",
        {
          origin: "git@github.com:o/proj.git",
          home: {
            "assets.yaml": "preferences: {}\n",
            "ledger.jsonl": "",
            "ledger.jsonl.rollup": deferIndex,
            "ledger.jsonl.rollup-0000000000000002": Buffer.concat([
              Buffer.from('{"event":"report","repo":"proj","ref":"ev1"}\n'),
              Buffer.from([0xc3]),
            ]),
          },
        },
        ["--event", "ev1", "--kind", "update"],
      ],
      [
        "R5 dup + 400 rows + ff 0a in rollup",
        {
          origin: "git@github.com:o/proj.git",
          home: {
            "assets.yaml": "preferences: {}\n",
            "ledger.jsonl": "",
            "ledger.jsonl.rollup": deferIndex,
            "ledger.jsonl.rollup-0000000000000002": Buffer.concat([
              Buffer.from('{"event":"report","repo":"proj","ref":"ev1"}\n' + padding),
              Buffer.from([0xff, 0x0a]),
            ]),
          },
        },
        ["--event", "ev1", "--kind", "update"],
      ],
    ];
    for (const [label, opts, args] of deferCases) {
      withFixture(opts, (box) => {
        const before = readdirSync(box.home).sort();
        const tsRes = runNative(box, args);
        assert.equal(tsRes.status, "defer", `${label}: ${JSON.stringify(tsRes)}`);
        assert.deepEqual(readdirSync(box.home).sort(), before, `${label}: no file written`);
        const pyRes = runPython(box, args);
        assert.equal(pyRes.status, 0, `${label}: ${pyRes.stdout}${pyRes.stderr}`);
      });
    }
  });
}
