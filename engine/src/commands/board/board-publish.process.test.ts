import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { PROCESS_HANG_TIMEOUT_MS } from "../../../tooling/process-timeout.fixture.ts";
import { runOrchPython } from "../../../tooling/python-oracle-worker.ts";
import { runBoard } from "./entry.ts";
import { plan, row } from "./owner-harness.process.test.ts";

const NOW = "2026-03-04T05:06:07+00:00";
const SIDECARS = ["", "-journal", "-wal", "-shm"] as const;
const LOCK_BASES = [
  ".tick.json.lock.sqlite",
  ".items.lock.sqlite",
  ".board-nudges.json.lock.sqlite",
  ".skill-versions.json.lock.sqlite",
] as const;
const LEGACY_LOCKS = [".board-nudges.json.lock", ".skill-versions.json.lock"] as const;
const FORGE_LOCKS = [
  ".forge-states.json",
  ".forge-states.json.lock",
  ...SIDECARS.map((suffix) => ".forge-states.json.lock.sqlite" + suffix),
] as const;

function makeBox() {
  const box = mkdtempSync(join(tmpdir(), "board-publish-"));
  const pdir = join(box, "plans");
  mkdirSync(pdir);
  writeFileSync(join(pdir, "p.md"), plan([row("p1", "running", "#12")], "Owner thread: owner-1"));
  const env = {
    PATH: process.env.PATH ?? "",
    HOME: box,
    XDG_CONFIG_HOME: join(box, ".config"),
    LANG: "C.UTF-8",
  };
  const cfgDir = join(box, ".config", "agent-orchestration");
  mkdirSync(cfgDir, { recursive: true });
  const assets = join(cfgDir, "assets.yaml");
  writeFileSync(assets, "version: 1\n");
  return { box, pdir, assets, env };
}

for (const base of LOCK_BASES) {
  for (const suffix of SIDECARS) {
    const name = base + suffix;
    void test(`board --publish refuses protected ${name} in parity with Python`, () => {
      const { box, pdir, assets, env } = makeBox();
      try {
        const target = join(pdir, name);
        const args = ["--publish", target, "--plans-dir", pdir, "--now", NOW];
        const ts = runBoard(args, { cwd: box, assetsPath: assets, home: box, env });
        const py = runOrchPython(["board", ...args], {
          cwd: box,
          input: "",
          env: { ...env, PYTHONDONTWRITEBYTECODE: "1", _AO_HANDED_OFF: "1" },
          timeoutMs: PROCESS_HANG_TIMEOUT_MS,
          isolated: false,
        });
        assert.equal(ts.status, "handled", JSON.stringify(ts));
        assert.equal(ts.exitCode, 1);
        assert.equal(py.status, 1);
        assert.equal(ts.stdout, py.stdout);
        assert.equal(ts.stderr, py.stderr);
        assert.equal(existsSync(target), false);
      } finally {
        rmSync(box, { recursive: true, force: true });
      }
    });
  }
}

for (const name of [...LEGACY_LOCKS, ...FORGE_LOCKS]) {
  void test(`board --publish refuses protected ${name}`, () => {
    const { box, pdir, assets, env } = makeBox();
    try {
      const target = join(pdir, name);
      const args = ["--publish", target, "--plans-dir", pdir, "--now", NOW];
      const ts = runBoard(args, { cwd: box, assetsPath: assets, home: box, env });
      assert.equal(ts.status, "handled", JSON.stringify(ts));
      assert.equal(ts.exitCode, 1);
      assert.ok(
        ts.stdout.includes("restore plan access and pass a writable board --publish file"),
        ts.stdout,
      );
      assert.equal(existsSync(target), false);
    } finally {
      rmSync(box, { recursive: true, force: true });
    }
  });
}

void test("board --publish writes indented JSON matching Python", () => {
  const { box, pdir, assets, env } = makeBox();
  try {
    const tsTarget = join(box, "ts-board.md");
    const pyTarget = join(box, "py-board.md");
    const baseArgs = ["--plans-dir", pdir, "--now", NOW];
    const ts = runBoard(["--publish", tsTarget, ...baseArgs], {
      cwd: box,
      assetsPath: assets,
      home: box,
      env,
    });
    const py = runOrchPython(["board", "--publish", pyTarget, ...baseArgs], {
      cwd: box,
      input: "",
      env: { ...env, PYTHONDONTWRITEBYTECODE: "1", _AO_HANDED_OFF: "1" },
      timeoutMs: PROCESS_HANG_TIMEOUT_MS,
      isolated: false,
    });
    assert.equal(ts.status, "handled", JSON.stringify(ts));
    assert.equal(ts.exitCode, 0);
    assert.equal(py.status, 0);
    assert.equal(ts.stdout, py.stdout);
    assert.equal(ts.stderr, py.stderr);
    assert.equal(readFileSync(tsTarget, "utf8"), readFileSync(pyTarget, "utf8"));
  } finally {
    rmSync(box, { recursive: true, force: true });
  }
});

function runPy(args: string[], box: string, env: Record<string, string>) {
  return runOrchPython(["board", ...args], {
    cwd: box,
    input: "",
    env: { ...env, PYTHONDONTWRITEBYTECODE: "1", _AO_HANDED_OFF: "1" },
    timeoutMs: PROCESS_HANG_TIMEOUT_MS,
    isolated: false,
  });
}

for (const mode of ["--json", "--publish"]) {
  void test(`board ${mode} preserves decision history and thread order and omits malformed cells`, () => {
    const { box, pdir, assets, env } = makeBox();
    try {
      const history =
        '[{"text":"Straße","at":"now","source":null,"meta":{"10":1.0,"2":[9007199254740993,-0.0,true],"age_hours":2}},{"at":"later","text":"ship"}]';
      const text = [
        "## Current state",
        "",
        "| ID | Item | State | Needs owner | Decisions | Threads | Thread harnesses |",
        "|---|---|---|---|---|---|---|",
        `| a | First | running | no | ${history} | t, 2, 0 | {"2":"two","0":"zero","t":"tag"} |`,
        "| b | Second | pending | no | broken | | |",
        '| c | Third | pending | no | [{"at":"now","text":3}] | | |',
        "| d | Fourth | pending | no | [] | | |",
        "",
      ].join("\n");
      const path = join(pdir, "p.md");
      writeFileSync(path, text);
      utimesSync(path, new Date(NOW), new Date(NOW));
      const target = join(box, "out.json");
      const args = [
        mode,
        ...(mode === "--publish" ? [target] : []),
        "--plans-dir",
        pdir,
        "--now",
        NOW,
      ];
      const ts = runBoard(args, { cwd: box, assetsPath: assets, home: box, env });
      assert.equal(ts.status, "handled", JSON.stringify(ts));
      assert.equal(ts.exitCode, 0);
      const actual = mode === "--publish" ? readFileSync(target, "utf8") : ts.stdout;
      assert.ok(actual.includes("9007199254740993"));
      assert.equal(actual.split('"decisions":').length - 1, 1);
      const py = runPy(args, box, env);
      assert.equal(py.status, 0);
      assert.equal(ts.stdout, py.stdout);
      assert.equal(ts.stderr, py.stderr);
      if (mode === "--publish") assert.equal(actual, readFileSync(target, "utf8"));
    } finally {
      rmSync(box, { recursive: true, force: true });
    }
  });
}

void test("board --publish populates thread_harnesses matching Python", () => {
  const { box, pdir, assets, env } = makeBox();
  try {
    const text = [
      "# Plan",
      "",
      "## Current state",
      "",
      "Owner thread: owner-1",
      "",
      "| ID | Item | State | PR / issue | Needs owner | Threads | Thread harnesses |",
      "|---|---|---|---|---|---|---|",
      '| p1 | Item p1 | running | #12 | no | t-abc | {"t-abc":"codex"} |',
      "",
    ].join("\n");
    writeFileSync(join(pdir, "p.md"), text);
    const tsTarget = join(box, "ts-board.json");
    const pyTarget = join(box, "py-board.json");
    const baseArgs = ["--plans-dir", pdir, "--now", NOW];
    const ts = runBoard(["--publish", tsTarget, ...baseArgs], {
      cwd: box,
      assetsPath: assets,
      home: box,
      env,
    });
    const py = runPy(["--publish", pyTarget, ...baseArgs], box, env);
    assert.equal(ts.status, "handled", JSON.stringify(ts));
    assert.equal(ts.exitCode, 0);
    assert.equal(py.status, 0);
    assert.equal(ts.stdout, py.stdout);
    assert.equal(ts.stderr, py.stderr);
    const tsText = readFileSync(tsTarget, "utf8");
    const pyText = readFileSync(pyTarget, "utf8");
    assert.equal(tsText, pyText);
    assert.ok(tsText.includes('"thread_harnesses"'), tsText);
    assert.ok(tsText.includes('"t-abc": "codex"'), tsText);
  } finally {
    rmSync(box, { recursive: true, force: true });
  }
});

void test("board --publish --reconcile matches Python output and payload", () => {
  const { box, pdir, assets, env } = makeBox();
  try {
    const tsTarget = join(box, "ts-board.json");
    const pyTarget = join(box, "py-board.json");
    const baseArgs = ["--reconcile", "--plans-dir", pdir, "--now", NOW];
    const ts = runBoard(["--publish", tsTarget, ...baseArgs], {
      cwd: box,
      assetsPath: assets,
      home: box,
      env,
    });
    const py = runPy(["--publish", pyTarget, ...baseArgs], box, env);
    assert.equal(ts.status, "handled", JSON.stringify(ts));
    assert.equal(ts.exitCode, 0);
    assert.equal(py.status, 0);
    assert.equal(ts.stdout, py.stdout);
    assert.equal(ts.stderr, py.stderr);
    assert.equal(readFileSync(tsTarget, "utf8"), readFileSync(pyTarget, "utf8"));
  } finally {
    rmSync(box, { recursive: true, force: true });
  }
});

void test("board --publish publishes an unowned overdue plan >= 10,000h", () => {
  const { box, pdir, assets, env } = makeBox();
  try {
    const planPath = join(pdir, "p.md");
    writeFileSync(planPath, plan([row("p1", "pending", "#12")]));
    const oldTime = new Date("2025-01-01T00:00:00Z");
    utimesSync(planPath, oldTime, oldTime);
    const tsTarget = join(box, "ts-board.json");
    const pyTarget = join(box, "py-board.json");
    const baseArgs = ["--plans-dir", pdir, "--now", NOW];
    const ts = runBoard(["--publish", tsTarget, ...baseArgs], {
      cwd: box,
      assetsPath: assets,
      home: box,
      env,
    });
    const py = runPy(["--publish", pyTarget, ...baseArgs], box, env);
    assert.equal(ts.status, "handled", JSON.stringify(ts));
    assert.equal(ts.exitCode, 0);
    assert.equal(py.status, 0);
    assert.equal(ts.stdout, py.stdout);
    assert.equal(ts.stderr, py.stderr);
    assert.equal(readFileSync(tsTarget, "utf8"), readFileSync(pyTarget, "utf8"));
  } finally {
    rmSync(box, { recursive: true, force: true });
  }
});

void test("board --publish matches Python for a stale owned plan", () => {
  const { box, pdir, assets, env } = makeBox();
  try {
    const planPath = join(pdir, "p.md");
    writeFileSync(planPath, plan([row("p1", "running", "#12")], "Owner thread: owner-1"));
    const staleTime = new Date(Date.parse(NOW) - 3 * 86_400_000);
    utimesSync(planPath, staleTime, staleTime);
    const tsTarget = join(box, "ts-board.json");
    const pyTarget = join(box, "py-board.json");
    const baseArgs = ["--plans-dir", pdir, "--now", NOW];
    const ts = runBoard(["--publish", tsTarget, ...baseArgs], {
      cwd: box,
      assetsPath: assets,
      home: box,
      env,
    });
    const py = runPy(["--publish", pyTarget, ...baseArgs], box, env);
    assert.equal(ts.status, "handled", JSON.stringify(ts));
    assert.equal(ts.exitCode, 0);
    assert.equal(py.status, 0);
    assert.equal(ts.stdout, py.stdout);
    assert.equal(ts.stderr, py.stderr);
    assert.equal(readFileSync(tsTarget, "utf8"), readFileSync(pyTarget, "utf8"));
  } finally {
    rmSync(box, { recursive: true, force: true });
  }
});

void test("board --publish --mine matches Python without writing owner side effects", () => {
  const { box, pdir, assets, env } = makeBox();
  try {
    const tsTarget = join(box, "ts-board.json");
    const pyTarget = join(box, "py-board.json");
    const baseArgs = ["--mine", "owner-1", "--plans-dir", pdir, "--now", NOW];
    const ts = runBoard(["--publish", tsTarget, ...baseArgs], {
      cwd: box,
      assetsPath: assets,
      home: box,
      env,
    });
    const py = runPy(["--publish", pyTarget, ...baseArgs], box, env);
    assert.equal(ts.status, "handled", JSON.stringify(ts));
    assert.equal(ts.exitCode, 0);
    assert.equal(py.status, 0);
    assert.equal(ts.stdout, py.stdout);
    assert.equal(ts.stderr, py.stderr);
    assert.equal(readFileSync(tsTarget, "utf8"), readFileSync(pyTarget, "utf8"));
    assert.equal(existsSync(join(pdir, ".skill-versions.json")), false);
  } finally {
    rmSync(box, { recursive: true, force: true });
  }
});

void test("board --publish emits stalled_conversations matching Python", () => {
  const { box, pdir, assets, env } = makeBox();
  try {
    const planText = [
      "# Plan",
      "",
      "Owner thread: owner-1",
      "",
      "## Current state",
      "",
      "| ID | Item | State | PR / issue | Needs owner | Threads | Thread harnesses |",
      "|---|---|---|---|---|---|---|",
      '| p1 | Item p1 | running | #12 | no | t-abc | {"t-abc":"codex"} |',
      "",
    ].join("\n");
    writeFileSync(join(pdir, "p.md"), planText);
    writeFileSync(
      join(pdir, ".conversations.tick.json"),
      JSON.stringify({
        observed_at: "2026-03-04T04:06:07Z",
        alerts: [
          {
            plan: "p",
            item: "p1",
            thread: "t-abc",
            harness: "codex",
            classification: "stalled",
          },
        ],
      }) + "\n",
    );
    const tsTarget = join(box, "ts-board.json");
    const pyTarget = join(box, "py-board.json");
    const baseArgs = ["--plans-dir", pdir, "--now", NOW];
    const ts = runBoard(["--publish", tsTarget, ...baseArgs], {
      cwd: box,
      assetsPath: assets,
      home: box,
      env,
    });
    const py = runPy(["--publish", pyTarget, ...baseArgs], box, env);
    assert.equal(ts.status, "handled", JSON.stringify(ts));
    assert.equal(ts.exitCode, 0);
    assert.equal(py.status, 0);
    assert.equal(ts.stdout, py.stdout);
    assert.equal(ts.stderr, py.stderr);
    assert.equal(readFileSync(tsTarget, "utf8"), readFileSync(pyTarget, "utf8"));
  } finally {
    rmSync(box, { recursive: true, force: true });
  }
});

for (const rel of ["new.md", ".items.lock.sqlite"] as const) {
  void test(`board --publish refuses dangling symlink targeting plans/${rel} in parity with Python`, () => {
    const { box, pdir, assets, env } = makeBox();
    try {
      const linkPath = join(box, "ln.json");
      symlinkSync(join(pdir, rel), linkPath);
      const args = ["--publish", linkPath, "--plans-dir", pdir, "--now", NOW];
      const ts = runBoard(args, { cwd: box, assetsPath: assets, home: box, env });
      const py = runPy(args, box, env);
      assert.equal(ts.status, "handled", JSON.stringify(ts));
      assert.equal(ts.exitCode, 1);
      assert.equal(py.status, 1);
      assert.equal(ts.stdout, py.stdout);
      assert.equal(ts.stderr, py.stderr);
      assert.equal(existsSync(join(pdir, rel)), false);
    } finally {
      rmSync(box, { recursive: true, force: true });
    }
  });
}

for (const rel of ["new.md", ".items.lock.sqlite"] as const) {
  void test(`board --publish refuses dangling symlink through repeated base symlink targeting plans/${rel}`, () => {
    const { box, pdir, assets, env } = makeBox();
    try {
      const realDir = join(box, "real");
      const varLink = join(box, "var");
      mkdirSync(realDir);
      symlinkSync(realDir, varLink);
      const realPdir = join(realDir, "plans");
      mkdirSync(realPdir);
      writeFileSync(
        join(realPdir, "p.md"),
        plan([row("p1", "running", "#12")], "Owner thread: owner-1"),
      );
      const symPdir = join(varLink, "plans");
      const linkPath = join(varLink, "ln.json");
      symlinkSync(join(symPdir, rel), linkPath);
      const args = ["--publish", linkPath, "--plans-dir", symPdir, "--now", NOW];
      const ts = runBoard(args, { cwd: box, assetsPath: assets, home: box, env });
      const py = runPy(args, box, env);
      assert.equal(ts.status, "handled", JSON.stringify(ts));
      assert.equal(ts.exitCode, 1);
      assert.equal(py.status, 1);
      assert.equal(ts.stdout, py.stdout);
      assert.equal(ts.stderr, py.stderr);
      assert.equal(existsSync(join(realPdir, rel)), false);
      assert.equal(existsSync(join(pdir, rel)), false);
    } finally {
      rmSync(box, { recursive: true, force: true });
    }
  });
}

for (const name of ["it's.md", "a\\b.md"] as const) {
  void test(`board --publish matches Python quoting for ${name}`, () => {
    const { box, pdir, assets, env } = makeBox();
    try {
      const target = join(pdir, name);
      const args = ["--publish", target, "--plans-dir", pdir, "--now", NOW];
      const ts = runBoard(args, { cwd: box, assetsPath: assets, home: box, env });
      const py = runPy(args, box, env);
      assert.equal(ts.status, "handled", JSON.stringify(ts));
      assert.equal(ts.exitCode, 1);
      assert.equal(py.status, 1);
      assert.equal(ts.stdout, py.stdout);
      assert.equal(ts.stderr, py.stderr);
      assert.equal(existsSync(target), false);
    } finally {
      rmSync(box, { recursive: true, force: true });
    }
  });
}

void test("board --publish matches Python 120-char path truncation when plans dir is missing", () => {
  const { box, assets, env } = makeBox();
  try {
    const missing = join(box, "no-such-plans");
    const target = join(box, "x".repeat(130) + ".json");
    const args = ["--publish", target, "--plans-dir", missing, "--now", NOW];
    const ts = runBoard(args, { cwd: box, assetsPath: assets, home: box, env });
    const py = runPy(args, box, env);
    assert.equal(ts.status, "handled", JSON.stringify(ts));
    assert.equal(ts.exitCode, 1);
    assert.equal(py.status, 1);
    assert.equal(ts.stdout, py.stdout);
    assert.equal(ts.stderr, py.stderr);
  } finally {
    rmSync(box, { recursive: true, force: true });
  }
});

for (const extraArgs of [[], ["--full"]] as const) {
  const mode = extraArgs.length === 0 ? "default" : "--full";
  void test(`board --publish (${mode}) prints review advisories in parity with Python`, () => {
    const { box, pdir, assets, env } = makeBox();
    try {
      const ledgerRows = Array.from({ length: 4 }, (_, i) =>
        JSON.stringify({
          event: "review-round",
          ts: "2026-03-04T01:00:00+00:00",
          ref: "#12",
          run_id: `run-${i}`,
          result: "findings",
          finding_classes: { regression: 1 },
        }),
      );
      writeFileSync(
        join(box, ".config", "agent-orchestration", "ledger.jsonl"),
        ledgerRows.join("\n") + "\n",
      );
      const tsTarget = join(box, "ts-board.json");
      const pyTarget = join(box, "py-board.json");
      const baseArgs = [...extraArgs, "--plans-dir", pdir, "--now", NOW];
      const ts = runBoard(["--publish", tsTarget, ...baseArgs], {
        cwd: box,
        assetsPath: assets,
        home: box,
        env,
      });
      const py = runPy(["--publish", pyTarget, ...baseArgs], box, env);
      assert.equal(ts.status, "handled", JSON.stringify(ts));
      assert.equal(ts.exitCode, 0);
      assert.equal(py.status, 0);
      assert.equal(ts.stdout, py.stdout);
      assert.equal(ts.stderr, py.stderr);
      assert.equal(readFileSync(tsTarget, "utf8"), readFileSync(pyTarget, "utf8"));
      assert.ok(
        ts.stdout.includes("note: advisory: PR-12: 4 review rounds exceed cap 3"),
        ts.stdout,
      );
      assert.ok(
        ts.stdout.includes("note: advisory: PR-12: review cap decision needed;"),
        ts.stdout,
      );
    } finally {
      rmSync(box, { recursive: true, force: true });
    }
  });
}

function putDecisionPlan(pdir: string, name: string, value: string, text = "Use saved seeds") {
  const path = join(pdir, `${name}.md`);
  writeFileSync(
    path,
    [
      "## Current state",
      "",
      "| ID | Item | State | PR / issue | Needs owner | Decisions |",
      "|---|---|---|---|---|---|",
      `| a | First | running | o/r#12 | no | [{"at":"n","text":"${text}","m":{"nested":[${value}]}}] |`,
      "",
    ].join("\n"),
  );
  utimesSync(path, new Date(NOW), new Date(NOW));
}

for (const value of ["NaN", "Infinity", "-Infinity", "1e999", "-1e999", '"NaN"']) {
  void test(`board page and publication handle decision metadata ${value}`, () => {
    const { box, pdir, assets, env } = makeBox();
    try {
      putDecisionPlan(pdir, "p", value);
      const base = ["--plans-dir", pdir, "--now", NOW];
      const page = ["--json", "--fields", "needs_owner", ...base];
      const host = { cwd: box, assetsPath: assets, home: box, env };
      const ts = runBoard(page, host);
      const py = runPy(page, box, env);
      assert.equal(py.status, 0);
      const projection: unknown = JSON.parse(py.stdout);
      assert.ok(projection !== null && typeof projection === "object" && "data" in projection);
      assert.deepEqual(projection.data, { needs_owner: 0 });
      assert.equal(ts.status, "handled", JSON.stringify(ts));
      assert.equal(ts.stdout, py.stdout);

      const target = join(box, "out.json");
      const publish = ["--publish", target, ...base];
      const published = runBoard(publish, host);
      assert.equal(published.status, "handled", JSON.stringify(published));
      const actual = readFileSync(target, "utf8");
      const expected = runPy(publish, box, env);
      assert.equal(expected.status, 0);
      assert.equal(published.exitCode, expected.status);
      assert.equal(published.stdout, expected.stdout);
      assert.equal(published.stderr, expected.stderr);
      assert.equal(actual, readFileSync(target, "utf8"));
      assert.ok(
        actual.includes(value.endsWith("e999") ? value.replace("1e999", "Infinity") : value),
      );
    } finally {
      rmSync(box, { recursive: true, force: true });
    }
  });
}

void test("board only rejects non-finite decisions when the page encodes them", () => {
  const { box, pdir, assets, env } = makeBox();
  try {
    for (const name of ["p", "q", "r"])
      putDecisionPlan(pdir, name, name === "r" ? "NaN" : "0", "x".repeat(1100));
    const args = ["--json", "--limit", "3500", "--plans-dir", pdir, "--now", NOW];
    const target = join(box, "out.json");
    const calls = join(box, "gh-calls");
    writeFileSync(join(box, "gh"), `#!/bin/sh\necho called >> '${calls}'\nexit 1\n`, {
      mode: 0o700,
    });
    const vars = { ...env, PATH: `${box}:${env.PATH}` };
    const host = { cwd: box, assetsPath: assets, home: box, env: vars };
    const first = runPy(args, box, vars);
    assert.equal(first.status, 0, first.stderr);
    assert.ok(first.stdout.includes('"plan":"p"'), first.stdout);
    assert.ok(!first.stdout.includes('"plan":"r"'), first.stdout);
    const compare = (flags: string[], status: number) => {
      writeFileSync(calls, "");
      const ts = runBoard(flags, host);
      assert.equal(ts.status, "handled", JSON.stringify(ts));
      const tsCalls = readFileSync(calls, "utf8");
      const tsFile = existsSync(target) ? readFileSync(target, "utf8") : undefined;
      writeFileSync(calls, "");
      const py = runPy(flags, box, vars);
      assert.equal(py.status, status, py.stdout + py.stderr);
      assert.deepEqual([ts.exitCode, ts.stdout, ts.stderr], [py.status, py.stdout, py.stderr]);
      assert.equal(tsCalls, readFileSync(calls, "utf8"));
      if (flags.includes("--reconcile")) assert.ok(tsCalls.length > 0);
      if (flags.includes("--publish")) {
        assert.ok(tsFile?.includes("NaN") === true);
        assert.equal(tsFile, readFileSync(target, "utf8"));
      }
    };
    compare(args, 0);
    compare([...args, "--reconcile"], 0);

    putDecisionPlan(pdir, "p", "NaN");
    const firstPage = ["--json", "--reconcile", "--plans-dir", pdir, "--now", NOW];
    compare(firstPage, 1);
    compare([...firstPage, "--publish", target], 1);
  } finally {
    rmSync(box, { recursive: true, force: true });
  }
});
