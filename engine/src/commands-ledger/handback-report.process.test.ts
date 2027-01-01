import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import {
  closeSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { runLedgerMutation } from "../commands/ledger/entry.ts";
import { runLedgerCommand } from "./entry.ts";

// Differential parity for `handback --report`: each handled case must print what the real orch.py
// prints for the same files, and write nothing.
const root = new URL("../../../", import.meta.url).pathname;
const orch = join(root, "skills/agent-orchestration/scripts/orch.py");
const URL_A = "https://github.com/o/proj/pull/3";
const OTHER = "https://github.com/other/thing/pull/9";

const bodies: Record<string, string> = {
  empty: "",
  delivery: `PR ${URL_A}, head 0123abc, checks green\n`,
  "other repo and its head": `PR ${URL_A}, head 0123abc\nPR ${OTHER}, head 1234567\nhead: ABCDEF12\n`,
  "head glued to a url": `${URL_A}head 0123abc\nsubhead 1111111 head 2222222\n`,
  "quoted url": 'PR https://github.com/o/pr"oj/pull/3, head 0123abc\n',
};
const flagSets = [[], ["--expect-pr"], ["--design-block"], ["--expect-pr", "--run-id", "R1"]];

function sandbox(report: string | Buffer, opts?: { reportName?: string; assets?: string }) {
  const dir = mkdtempSync(join(tmpdir(), "handback-report-"));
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
  for (const args of [
    ["init", "-q"],
    ["remote", "add", "origin", "git@github.com:o/proj.git"],
  ])
    spawnSync("git", args, { cwd: work, env });
  const reportName = opts?.reportName ?? "r.md";
  writeFileSync(join(work, reportName), report);
  if (opts?.assets !== undefined) writeFileSync(env.AGENT_ORCHESTRATION_ASSETS, opts.assets);
  const paths = { cwd: work, assetsPath: env.AGENT_ORCHESTRATION_ASSETS, env };
  return { dir, home, work, env, paths, reportName };
}

function compare(
  report: string,
  flags: string[],
  opts?: { reportName?: string; assets?: string },
): void {
  const box = sandbox(report, opts);
  try {
    const args = ["--ref", "task-1", "--report", box.reportName, ...flags];
    const actual = runLedgerCommand("handback", args, box.paths);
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
    assert.deepEqual(readdirSync(box.home), opts?.assets === undefined ? [] : ["assets.yaml"]);
  } finally {
    rmSync(box.dir, { recursive: true, force: true });
  }
}

for (const [name, body] of Object.entries(bodies)) {
  for (const status of ["STATUS: DONE", "STATUS: ESCALATE"]) {
    await test(`${status}: ${name}`, () => {
      for (const flags of flagSets) compare(`\n${status}\n${body}`, flags);
    });
  }
}

await test("a byte-order mark is stripped before the status line", () => {
  compare(`\uFEFFSTATUS: DONE\nPR ${URL_A}, head 0123abc\n`, ["--expect-pr"]);
  compare("\uFEFF\nSTATUS: ESCALATE\n", []);
});

// `url.*.insteadOf` set in only one of the two environments: the caller's alone decides which
// repository `origin` names, and so whether the pull request is this checkout's.
const REWRITE = {
  GIT_CONFIG_COUNT: "1",
  GIT_CONFIG_KEY_0: "url.git@github.com:o/proj.insteadOf",
  GIT_CONFIG_VALUE_0: "alias:proj",
};
for (const [name, caller, outer, status] of [
  ["only the caller rewrites", REWRITE, {}, "done"],
  ["only the process rewrites", {}, REWRITE, "incomplete"],
] as const) {
  await test(`expected repository when ${name}`, () => {
    const box = sandbox(`STATUS: DONE\nPR ${URL_A}, head 0123abc\n`);
    const saved = { ...process.env };
    try {
      spawnSync("git", ["remote", "set-url", "origin", "alias:proj"], {
        cwd: box.work,
        env: box.env,
      });
      Object.assign(process.env, outer);
      const env = { ...box.env, ...caller };
      const args = ["--ref", "task-1", "--report", "r.md", "--expect-pr"];
      const inputs = { ...box.paths, env, skillVersion: "0.0.0" };
      const actual = runLedgerMutation("handback", args, inputs);
      const expected = spawnSync("python3", ["-I", orch, "handback", ...args], {
        cwd: box.work,
        env,
        encoding: "utf8",
      });
      assert.equal(actual.status, "handled", JSON.stringify(actual));
      assert.deepEqual(
        [actual.exitCode, actual.stdout, actual.stderr],
        [expected.status, expected.stdout, expected.stderr],
      );
      assert.ok(actual.stdout.includes(`handback: ${status} |`), actual.stdout);
    } finally {
      for (const key of Object.keys(outer)) {
        if (saved[key] === undefined) delete process.env[key];
        else process.env[key] = saved[key];
      }
      rmSync(box.dir, { recursive: true, force: true });
    }
  });
}

await test("Git runs from the checkout root, relative Git selectors defer", () => {
  const box = sandbox("");
  try {
    const sub = join(box.work, "sub");
    mkdirSync(sub);
    writeFileSync(join(sub, "r.md"), `STATUS: DONE\nPR ${URL_A}, head 0123abc\n`);
    spawnSync("git", ["remote", "set-url", "origin", "alias:proj"], {
      cwd: box.work,
      env: box.env,
    });
    writeFileSync(
      join(box.work, "global"),
      '[url "git@github.com:o/proj"]\n\tinsteadOf = alias:proj\n',
    );
    const args = ["--ref", "task-1", "--report", "r.md", "--expect-pr"];
    const run = (extra: Record<string, string>) => {
      const env = { ...box.env, ...extra };
      const inputs = { ...box.paths, cwd: sub, env, skillVersion: "0.0.0" };
      const actual = runLedgerMutation("handback", args, inputs);
      const options = { cwd: sub, env, encoding: "utf8" } as const;
      return { actual, expected: spawnSync("python3", ["-I", orch, "handback", ...args], options) };
    };
    // Relative to the root this file exists; relative to `sub` it does not.
    const { actual, expected } = run({ GIT_CONFIG_GLOBAL: "global" });
    assert.equal(actual.status, "handled", JSON.stringify(actual));
    assert.equal(actual.stdout, expected.stdout);
    assert.ok(actual.stdout.includes("handback: done |"), actual.stdout);
    spawnSync("git", ["remote", "set-url", "origin", "git@github.com:o/proj.git"], {
      cwd: box.work,
      env: box.env,
    });
    const relative = run({ GIT_DIR: "../.git", GIT_WORK_TREE: ".." });
    assert.equal(relative.actual.status, "defer", JSON.stringify(relative.actual));
    assert.ok(relative.expected.stdout.includes("handback: incomplete |"));
  } finally {
    rmSync(box.dir, { recursive: true, force: true });
  }
});

await test("a path with .. is Python's to open", () => {
  const box = sandbox("STATUS: DONE\n");
  try {
    mkdirSync(join(box.dir, "other", "child"), { recursive: true });
    writeFileSync(join(box.dir, "other", "r.md"), "STATUS: ESCALATE\n");
    writeFileSync(join(box.dir, "other", "only.md"), "STATUS: ESCALATE\n");
    symlinkSync("../other/child", join(box.work, "linked"));
    const run = (report: string, ...flags: string[]) => {
      const args = ["--ref", "task-1", "--report", report, ...flags];
      const options = { cwd: box.work, env: box.env, encoding: "utf8" } as const;
      return {
        actual: runLedgerCommand("handback", args, box.paths),
        expected: spawnSync("python3", ["-I", orch, "handback", ...args], options),
      };
    };
    for (const [report, code, output] of [
      ["linked/../r.md", 0, "declared status: escalate"],
      ["linked/../only.md", 0, "declared status: escalate"],
      ["missing/../r.md", 1, "a readable report"],
    ] as const) {
      const { actual, expected } = run(report);
      assert.equal(actual.status, "defer", JSON.stringify(actual));
      assert.equal(expected.status, code);
      assert.ok(expected.stdout.includes(output), expected.stdout);
    }
    // Lexically absent, but Python finds this sidecar through the link.
    const sidecar = run("r.md", "--receipt", "linked/../only.md");
    assert.equal(sidecar.actual.status, "defer", JSON.stringify(sidecar.actual));
    assert.ok(!sidecar.expected.stdout.includes("supply a readable JSON file"));
    // Python drops a trailing slash and `.`, as the port does.
    for (const report of ["r.md/", "./r.md"]) {
      const { actual, expected } = run(report);
      assert.equal(actual.status, "handled", JSON.stringify(actual));
      assert.equal(actual.stdout, expected.stdout);
    }
  } finally {
    rmSync(box.dir, { recursive: true, force: true });
  }
});

await test("a missing receipt sidecar is refused like Python", () => {
  compare("STATUS: DONE\n", ["--receipt", "none.json"]);
});

await test("a missing receipt sidecar with --ledger defers to Python", () => {
  const box = sandbox("STATUS: DONE\n");
  try {
    const args = [
      "--ref",
      "task-1",
      "--report",
      "r.md",
      "--receipt",
      "no.json",
      "--ledger",
      box.home,
    ];
    const actual = runLedgerCommand("handback", args, box.paths);
    assert.deepEqual(actual, { status: "defer", reason: "receipt intake flags need Python" });
  } finally {
    rmSync(box.dir, { recursive: true, force: true });
  }
});

const REAL_ASSETS =
  "providers:\n  - id: openai\npreferences:\n  ledger:\n    repo_aliases:\n      legacy: proj\n";

const delivery = `PR ${URL_A}, head 0123abc, checks green\n`;

await test("real host with assets.yaml present handles DONE and ESCALATE reports", () => {
  for (const status of ["STATUS: DONE", "STATUS: ESCALATE"]) {
    for (const flags of flagSets) {
      compare(`${status}\n${delivery}`, flags, { assets: REAL_ASSETS });
    }
  }
  compare("STATUS: DONE\n", ["--expect-pr"], { assets: REAL_ASSETS });
});

await test("report path needing shell quoting is handled and matches shlex.quote", () => {
  for (const reportName of ["my report.md", "it's.md"]) {
    compare(`STATUS: DONE\n${delivery}`, [], { reportName, assets: REAL_ASSETS });
    compare(`STATUS: DONE\n${delivery}`, ["--design-block"], {
      reportName,
      assets: REAL_ASSETS,
    });
  }
});

await test("no status line without --expect-pr or with detected delivery is handled", () => {
  compare("no status here\n", [], { assets: REAL_ASSETS });
  compare("no status here\n", ["--design-block"], { assets: REAL_ASSETS });
  compare(delivery, [], { assets: REAL_ASSETS });
  compare(delivery, ["--expect-pr"], { assets: REAL_ASSETS });
  compare(delivery, ["--design-block"], { assets: REAL_ASSETS });
  compare("head 0123abc\n", ["--expect-pr"], { assets: REAL_ASSETS });
});

await test("run-id validation matches Python for percent-encoded and invalid values", () => {
  compare(`STATUS: DONE\n${delivery}`, ["--run-id", "run%3A1"], { assets: REAL_ASSETS });
  compare(`STATUS: DONE\n${delivery}`, ["--run-id", "ns/run:1"], { assets: REAL_ASSETS });
  compare("STATUS: DONE\n", ["--run-id", "a b"], { assets: REAL_ASSETS });
});

await test("missing remotes with --expect-pr fall back to checkout Repo-name policy", () => {
  const box = sandbox(`STATUS: DONE\nPR ${URL_A}, head 0123abc\n`, { assets: REAL_ASSETS });
  try {
    spawnSync("git", ["remote", "remove", "origin"], { cwd: box.work, env: box.env });
    writeFileSync(join(box.work, "AGENTS.md"), "## Orchestration\n\n- Repo-name: proj\n");
    const args = ["--ref", "task-1", "--report", "r.md", "--expect-pr"];
    const actual = runLedgerCommand("handback", args, box.paths);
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
    assert.ok(actual.stdout.includes("handback: done |"), actual.stdout);
  } finally {
    rmSync(box.dir, { recursive: true, force: true });
  }
});

await test("underscore args stay unquoted and all 128 ASCII chars match shlex.quote", () => {
  const box = sandbox("STATUS: DONE\n", { reportName: "my_report.md", assets: REAL_ASSETS });
  try {
    const args = ["--ref", "task_1", "--report", "my_report.md", "--run-id", "a_b%"];
    const actual = runLedgerCommand("handback", args, box.paths);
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
    const emptyBox = sandbox("STATUS: DONE\n");
    try {
      const missing = ["--ref", "task_1", "--report", "missing_report.md", "--run-id", "a_b%"];
      const missActual = runLedgerCommand("handback", missing, emptyBox.paths);
      const missExpected = spawnSync("python3", ["-I", orch, "handback", ...missing], {
        cwd: emptyBox.work,
        env: emptyBox.env,
        encoding: "utf8",
      });
      assert.equal(missActual.status, "handled");
      assert.equal(missActual.stdout, missExpected.stdout);
      assert.ok(
        missActual.stdout.includes("--report missing_report.md --ref task_1 --run-id a_b%"),
        missActual.stdout,
      );
      const quoted = JSON.parse(
        spawnSync(
          "python3",
          [
            "-c",
            "import json, shlex; print(json.dumps([shlex.quote('a' + chr(i) + 'b') for i in range(128)]))",
          ],
          { encoding: "utf8" },
        ).stdout,
      ) as string[];
      for (let code = 0; code < 128; code++) {
        const value = `a${String.fromCharCode(code)}b`;
        const call = ["--ref", "task-1", "--report", "no-such.md", "--run-id", value];
        const res = runLedgerCommand("handback", call, emptyBox.paths);
        if (code < 32 || code === 127) {
          assert.equal(res.status, "defer", `control char ${code}`);
          continue;
        }
        assert.equal(res.status, "handled", `ascii char ${code}`);
        const marker = "--run-id ";
        const at = res.stdout.indexOf(marker);
        assert.ok(at >= 0, res.stdout);
        assert.equal(res.stdout.slice(at + marker.length).trimEnd(), quoted[code], `char ${code}`);
      }
      const nonAscii = runLedgerCommand(
        "handback",
        ["--ref", "task-1", "--report", "no-such.md", "--run-id", "aéb"],
        emptyBox.paths,
      );
      assert.equal(nonAscii.status, "defer");
    } finally {
      rmSync(emptyBox.dir, { recursive: true, force: true });
    }
  } finally {
    rmSync(box.dir, { recursive: true, force: true });
  }
});

await test("CRLF line endings with BOM and underscore match Python", () => {
  compare(`\uFEFFSTATUS: DONE\r\n${delivery.replace("\n", "\r\n")}`, ["--expect-pr"], {
    reportName: "my_report.md",
    assets: REAL_ASSETS,
  });
  compare("STATUS: ESCALATE\r\n", [], { reportName: "my_report.md", assets: REAL_ASSETS });
});

await test("missing report action uses Python repr for quotes and backslashes", () => {
  const box = sandbox("STATUS: DONE\n");
  try {
    for (const report of ["it's.md", "a'\"b", "q\\b.md", "both'\"q.md"]) {
      const args = ["--ref", "task-1", "--report", report];
      const actual = runLedgerCommand("handback", args, box.paths);
      const expected = spawnSync("python3", ["-I", orch, "handback", ...args], {
        cwd: box.work,
        env: box.env,
        encoding: "utf8",
      });
      assert.equal(actual.status, "handled", report);
      assert.deepEqual(
        [actual.exitCode, actual.stdout, actual.stderr],
        [expected.status, expected.stdout, expected.stderr],
        report,
      );
    }
    for (const report of ["bad\x01.md", "café.md"]) {
      const res = runLedgerCommand("handback", ["--ref", "task-1", "--report", report], box.paths);
      assert.equal(res.status, "defer", JSON.stringify(report));
    }
  } finally {
    rmSync(box.dir, { recursive: true, force: true });
  }
});

const native: Array<[string, string, string[]]> = [
  ["no status line with --expect-pr", "text\n", ["--expect-pr"]],
  ["blocked", "STATUS: BLOCKED\n", []],
  ["incomplete", "STATUS: INCOMPLETE\n", []],
  ["JSON adapter object", JSON.stringify({ result: `STATUS: DONE\n${delivery}` }), []],
  ["JSON string", JSON.stringify("STATUS: DONE\nfoo"), []],
  ["JSON array", JSON.stringify(["STATUS: ESCALATE\nx"]), []],
  ["JSON key with head SHA", JSON.stringify({ "head abcdef1": 1 }), []],
  ["JSON scalar null", "null", []],
  ["JSON scalar true", "true", []],
  ["JSON scalar number", "42", []],
  ["double BOM", "\uFEFF\uFEFFSTATUS: DONE\n", []],
  ["double BOM CRLF", "\uFEFF\uFEFFSTATUS: DONE\r\n", []],
  ["JSON numeric keys keep adapter order", '{"2":"STATUS: ESCALATE","1":"STATUS: DONE"}', []],
  [
    "duplicate adapter keys use the last value",
    '{"2":"STATUS: ESCALATE","1":"STATUS: DONE","\\u0032":"STATUS: DONE"}',
    [],
  ],
  [
    "JSON non-finite values are ignored",
    '{"model":NaN,"text":"STATUS: DONE","value":-Infinity}',
    [],
  ],
  ["incomplete design block", "STATUS: INCOMPLETE\n", ["--design-block"]],
  [
    "design block missing a run",
    "STATUS: BLOCKED\n",
    ["--design-block", "--effective", "openai:gpt-5@low"],
  ],
  ["design block missing a rung", "STATUS: BLOCKED\n", ["--design-block", "--run-id", "run"]],
  ["blocked with invalid run", "STATUS: BLOCKED\n", ["--run-id", "bad run"]],
  [
    "bounded repeated URL prefixes",
    "http://a/".repeat(25_000),
    ["--expect-pr", "--now", "2026-11-20T20:00:00Z"],
  ],
  [
    "unrelated delivery with explicit name",
    `See ${URL_A}, head 0123abc\n`,
    ["--repo", "elsewhere"],
  ],
  [
    "unrelated delivery with qualified repo",
    `See ${URL_A}, head 0123abc\n`,
    ["--repo", "https://github.com/other/thing.git/"],
  ],
  ["same delivery with explicit name", delivery, ["--repo", "PROJ", "--expect-pr"]],
  ["same delivery with qualified repo", delivery, ["--repo", "github.com/o/proj", "--expect-pr"]],
  ["ref names a different forge repo", delivery, ["--ref", "github.com/other/thing#7"]],
  ["ref names a different pull request", delivery, ["--ref", OTHER]],
  [
    "ref credentials and query are stripped",
    delivery,
    ["--ref", "https://u:p@github.com/other/thing/pull/9?token=test"],
  ],
  ["cleaned ref for a manual completion", "STATUS: INCOMPLETE\n", ["--ref", "./labels/task name"]],
];
for (const [name, body, flags] of native) {
  await test(`native report parity: ${name}`, () => compare(body, flags));
}

await test("a completed latest dispatch leaves older runs unselected on replay", () => {
  const box = sandbox("STATUS: INCOMPLETE\n", { assets: REAL_ASSETS });
  const ledger = join(box.home, "ledger.jsonl");
  const common = {
    repo: "proj",
    ref: "task-1",
    role: "implementer",
    effective: "openai:gpt-5@low",
    ts: "2026-11-20T20:00:00Z",
  };
  const before =
    [
      { ...common, event: "dispatch", run_id: "older" },
      { ...common, event: "dispatch", run_id: "latest" },
      { ...common, event: "complete", run_id: "latest", outcome: "incomplete" },
    ]
      .map((row) => JSON.stringify(row))
      .join("\n") + "\n";
  try {
    writeFileSync(ledger, before);
    const args = ["--ref", "task-1", "--report", "r.md", "--now", "2026-11-20T21:00:00Z"];
    const actual = runLedgerCommand("handback", args, box.paths);
    const expected = spawnSync("python3", ["-I", orch, "handback", ...args], {
      cwd: box.work,
      env: box.env,
      encoding: "utf8",
      timeout: 5000,
    });
    assert.equal(actual.status, "handled", JSON.stringify(actual));
    assert.deepEqual(
      [actual.exitCode, actual.stdout, actual.stderr],
      [expected.status, expected.stdout, expected.stderr],
    );
    assert.ok(actual.stdout.includes("--run-id '<run-id>'"));
    assert.equal(readFileSync(ledger, "utf8"), before);
  } finally {
    rmSync(box.dir, { recursive: true, force: true });
  }
});

await test("native CLI reads JSON adapter output on stdin", () => {
  const payload = JSON.stringify({
    pull_requests: [URL_A],
    output: [{ text: delivery }],
    meta: "head abcdef1",
  });
  const box = sandbox(payload);
  const input = openSync(join(box.work, box.reportName), "r");
  try {
    const args = ["handback", "--ref", "task-1", "--report", "-"];
    const options = { cwd: box.work, encoding: "utf8" } as const;
    const expected = spawnSync("python3", ["-I", orch, ...args], {
      ...options,
      env: box.env,
      input: payload,
      timeout: 5000,
    });
    const actual = spawnSync(process.execPath, [join(root, "engine/src/cli.ts"), ...args], {
      ...options,
      env: { ...box.env, AO_ALLOW_PYTHON: "0" },
      stdio: [input, "pipe", "pipe"],
      timeout: 5000,
    });
    assert.deepEqual(
      [actual.status, actual.stdout, actual.stderr],
      [expected.status, expected.stdout, expected.stderr],
    );
    assert.equal(actual.status, 0);
    assert.ok(actual.stdout.includes("verify delivery"));
    assert.deepEqual(readdirSync(box.home), []);
  } finally {
    closeSync(input);
    rmSync(box.dir, { recursive: true, force: true });
  }
});

const deferred: Array<[string, string | Buffer, string[], string?, string?]> = [
  ["receipt block", "STATUS: DONE\n```orch-receipt\n{}\n```\n", []],
  ["present sidecar", "STATUS: DONE\n", ["--receipt", "r.md"]],
  ["not UTF-8", Buffer.from([0x53, 0xff]), []],
  ["huge", `STATUS: DONE\n${"x".repeat(300_000)}`, []],
  ["non-ASCII url", "STATUS: DONE\nhttps://github.com/ñ/proj/pull/3\n", []],
  ["invalid assets.yaml", "STATUS: DONE\n", [], "- id: codex\n"],
];
for (const [name, report, flags, assets] of deferred) {
  await test(`defers: ${name}`, () => {
    const box = sandbox(report, assets === undefined ? undefined : { assets });
    try {
      const args = ["--ref", "task-1", "--report", "r.md", ...flags];
      const result = runLedgerCommand("handback", args, box.paths);
      assert.equal(result.status, "defer");
    } finally {
      rmSync(box.dir, { recursive: true, force: true });
    }
  });
}

const VALID_BLOCKED_RECEIPT = JSON.stringify({
  STATUS: "BLOCKED",
  PR: null,
  HEAD: null,
  CHECKS: "passed",
  OBSTACLES: ["need input"],
  VERIFICATION: [],
  SUMMARY: "blocked",
});
const VALID_HEAD_RECEIPT = JSON.stringify({
  STATUS: "BLOCKED",
  PR: null,
  HEAD: "0123456789abcdef0123456789abcdef01234567",
  CHECKS: "passed",
  OBSTACLES: [],
  VERIFICATION: [],
  SUMMARY: "blocked with head",
});

for (const repo of ["legacy", " legacy\t"]) {
  await test(`a recent selection under ${JSON.stringify(repo)} needs a second write`, () => {
    const report = `STATUS: BLOCKED\n\n\`\`\`orch-receipt\n${VALID_BLOCKED_RECEIPT}\n\`\`\`\n`;
    const box = sandbox(report, { assets: REAL_ASSETS });
    try {
      const ledger = join(box.home, "ledger.jsonl");
      const selection = `${JSON.stringify({
        event: "select",
        ts: new Date(Date.now() - 1000).toISOString(),
        repo,
        ref: "task-1",
        role: "implementer",
        run_id: "selected-run",
        effective: "openai:gpt@low",
      })}\n`;
      writeFileSync(ledger, selection);
      const args = ["--ref", "task-1", "--report", "r.md"];
      const actual = runLedgerMutation("handback", args, { ...box.paths, skillVersion: "0.0.0" });
      assert.deepEqual(actual, { status: "defer", reason: "stored repository is aliased" });
      assert.deepEqual(readdirSync(box.home).sort(), ["assets.yaml", "ledger.jsonl"]);
      assert.equal(readFileSync(ledger, "utf8"), selection);
    } finally {
      rmSync(box.dir, { recursive: true, force: true });
    }
  });
}

await test("F2: invalid flags archive only and missing blocks leave the tree untouched", () => {
  const reportText = `STATUS: BLOCKED\n\n\`\`\`orch-receipt\n${VALID_HEAD_RECEIPT}\n\`\`\`\n`;
  const box = sandbox(reportText, { assets: REAL_ASSETS });
  try {
    const args = ["--ref", "task-1", "--report", "r.md", "--run-id", "invalid!"];
    const result = runLedgerMutation("handback", args, { ...box.paths, skillVersion: "0.0.0" });
    assert.equal(result.status, "handled");
    assert.deepEqual(readdirSync(box.home).sort(), ["assets.yaml", "ledger.jsonl.receipts"]);
  } finally {
    rmSync(box.dir, { recursive: true, force: true });
  }

  const missingBlock = sandbox("STATUS: BLOCKED\nmentions orch-receipt in prose\n", {
    assets: REAL_ASSETS,
  });
  try {
    const args = ["--ref", "task-1", "--report", "r.md"];
    const result = runLedgerMutation("handback", args, {
      ...missingBlock.paths,
      skillVersion: "0.0.0",
    });
    assert.equal(result.status, "defer");
    assert.deepEqual(readdirSync(missingBlock.home), ["assets.yaml"]);
  } finally {
    rmSync(missingBlock.dir, { recursive: true, force: true });
  }

  const sidecarBox = sandbox("STATUS: BLOCKED\n", { assets: REAL_ASSETS });
  try {
    writeFileSync(join(sidecarBox.work, "sidecar.json"), VALID_HEAD_RECEIPT);
    const args = [
      "--ref",
      "task-1",
      "--report",
      "r.md",
      "--receipt",
      "sidecar.json",
      "--run-id",
      "invalid!",
    ];
    const result = runLedgerMutation("handback", args, {
      ...sidecarBox.paths,
      skillVersion: "0.0.0",
    });
    assert.equal(result.status, "handled");
    assert.deepEqual(readdirSync(sidecarBox.home).sort(), ["assets.yaml", "ledger.jsonl.receipts"]);
  } finally {
    rmSync(sidecarBox.dir, { recursive: true, force: true });
  }
});

await test("F2: corrupt SQLite lock defers with zero writes and keeps the lock file", () => {
  const reportText = `STATUS: BLOCKED\n\n\`\`\`orch-receipt\n${VALID_BLOCKED_RECEIPT}\n\`\`\`\n`;
  const box = sandbox(reportText, { assets: REAL_ASSETS });
  try {
    const lock = join(box.home, "ledger.jsonl.write.lock.sqlite");
    writeFileSync(lock, "not a sqlite database", { mode: 0o600 });
    const args = ["--ref", "task-1", "--report", "r.md"];
    const result = runLedgerMutation("handback", args, { ...box.paths, skillVersion: "0.0.0" });
    assert.equal(result.status, "defer");
    assert.deepEqual(readdirSync(box.home).sort(), [
      "assets.yaml",
      "ledger.jsonl.write.lock.sqlite",
    ]);
    assert.equal(readFileSync(lock, "utf8"), "not a sqlite database");
  } finally {
    rmSync(box.dir, { recursive: true, force: true });
  }
});

await test("F3: concurrent receipt writers append at most one ledger row", async () => {
  const reportText = `STATUS: BLOCKED\n\n\`\`\`orch-receipt\n${VALID_BLOCKED_RECEIPT}\n\`\`\`\n`;
  const box = sandbox(reportText, { assets: REAL_ASSETS });
  try {
    const entry = join(root, "engine/src/commands/ledger/entry.ts");
    const script = `
      import { runLedgerMutation } from ${JSON.stringify(entry)};
      const env = JSON.parse(process.argv[1]);
      const res = runLedgerMutation("handback", ["--ref", "task-1", "--report", "r.md"], {
        cwd: process.argv[2],
        assetsPath: env.AGENT_ORCHESTRATION_ASSETS,
        env,
        skillVersion: "0.0.0",
      });
      if (res.status !== "handled") {
        console.error(JSON.stringify(res));
        process.exit(2);
      }
    `;
    // Each writer signs its rows with its own host id, so the row names who wrote it.
    const run = (host: string) =>
      new Promise<{ host: string; code: number | null; stderr: string }>((resolvePromise) => {
        const env = { ...box.env, AO_HOST_ID: host };
        const child = spawn(
          process.execPath,
          ["--input-type=module", "-e", script, JSON.stringify(env), box.work],
          { cwd: box.work, env, stdio: ["ignore", "pipe", "pipe"] },
        );
        let stderr = "";
        child.stderr.on("data", (chunk: Buffer) => {
          stderr += chunk.toString("utf8");
        });
        child.on("close", (code) => resolvePromise({ host, code, stderr }));
      });
    const results = await Promise.all([run("a".repeat(32)), run("b".repeat(32))]);
    // The writer that loses the race may hand the call to Python; that deferral must write nothing.
    const yielded = ["handback ledger changed", "ledger lock is unusable or busy"].map((reason) =>
      JSON.stringify({ status: "defer", reason }),
    );
    for (const r of results)
      if (r.code !== 0) {
        assert.equal(r.code, 2, r.stderr);
        assert.ok(yielded.includes(r.stderr.trim()), r.stderr);
      }
    const lines = readFileSync(join(box.home, "ledger.jsonl"), "utf8")
      .trim()
      .split("\n")
      .filter(Boolean);
    assert.equal(lines.length, 1, lines.join("\n"));
    // A deferred writer must have written nothing, so the single row belongs to one that answered.
    const answered = results.filter((r) => r.code === 0).map((r) => r.host);
    const author = (JSON.parse(lines[0] ?? "{}") as { host_id?: string }).host_id;
    assert.ok(answered.includes(author ?? ""), lines.join("\n"));
  } finally {
    rmSync(box.dir, { recursive: true, force: true });
  }
});

await test("HB2: --receipt with a regular file at ledger.jsonl.receipts defers without write lock", () => {
  const box = sandbox("STATUS: BLOCKED\n", { assets: REAL_ASSETS });
  try {
    writeFileSync(join(box.work, "sidecar.json"), VALID_BLOCKED_RECEIPT);
    writeFileSync(join(box.home, "ledger.jsonl.receipts"), "not a directory", { mode: 0o600 });
    const args = ["--ref", "task-1", "--report", "r.md", "--receipt", "sidecar.json"];
    const result = runLedgerMutation("handback", args, { ...box.paths, skillVersion: "0.0.0" });
    assert.equal(result.status, "defer");
    assert.deepEqual(readdirSync(box.home).sort(), ["assets.yaml", "ledger.jsonl.receipts"]);
  } finally {
    rmSync(box.dir, { recursive: true, force: true });
  }
});

await test("a harnesses section does not send a report to Python", () => {
  for (const preferences of ["{board: {language: en}}", "{select: {early_handback_limit: 1}}"]) {
    const assets = `${REAL_ASSETS}harnesses:\n  t3:\n    preferences: ${preferences}\n`;
    compare(`STATUS: DONE\n${delivery}`, [], { assets });
    compare(`STATUS: ESCALATE\n${delivery}`, ["--design-block"], { assets });
  }
});

await test("empty values in an overlay's early-handback fields answer as Python does", () => {
  for (const value of ["null", "0", "0.0", '""', "[]", "{}", "false"])
    for (const field of ["handback: {auto_classify: V}", "select: {early_handback_limit: V}"]) {
      const preferences = `{${field.replace("V", value)}}`;
      const assets = `${REAL_ASSETS}harnesses:\n  t3:\n    preferences: ${preferences}\n`;
      compare(`STATUS: DONE\n${delivery}`, [], { assets });
    }
});
