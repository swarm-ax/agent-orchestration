import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";

import { PROCESS_HANG_TIMEOUT_MS } from "../../../tooling/process-timeout.fixture.ts";
import { compare, type Case } from "./close-harness.process.test.ts";
import { runPlansReopen } from "./entry.ts";

const NOW = ["--now", "2026-02-03T04:05:06Z"];
const HEAD = "| ID | Item | State | PR / issue | Needs owner | Threads | Note | After | Updated |";
const SEP = "| --- | --- | --- | --- | --- | --- | --- | --- | --- |";
const plan = (rows: string[], extra: string[] = ["Owner thread: t-1"]): string =>
  ["# Plan", "", "## Current state", ...extra, "", HEAD, SEP, ...rows, ""].join("\n");
const cache = (entries: Record<string, Record<string, { state: string; ts?: string }>>): string =>
  JSON.stringify(entries);
const close = (name: string, c: Partial<Case>): Case => ({
  name: `close ${name}`,
  args: ["close", "p.md", "--note", "Done", ...NOW],
  files: { "p.md": plan(["| a | First | done | acme/app#7 | no |  |  |  |  |"]) },
  ...c,
});
const pythonDir = dirname(execFileSync("which", ["python3"], { encoding: "utf8" }).trim());

const cases: Case[] = [
  close("with empty forge cache", { home: { ".forge-states.json": "{}" } }),
  close("with dangling forge cache", {
    setup: (_, home) => symlinkSync("missing", join(home, ".forge-states.json")),
  }),
  close("with corrupt or non-object forge cache", {
    home: { ".forge-states.json": "{not json" },
  }),
  close("with non-object JSON forge cache", { home: { ".forge-states.json": "[]" } }),
  close("with invalid UTF-8 forge cache", {
    setup: (_, home) =>
      writeFileSync(join(home, ".forge-states.json"), Buffer.from([0xff, 0x7b, 0x7d])),
  }),
  close("keeps done item with cached open ref while ignoring dropped and closed", {
    files: {
      "p.md": plan([
        "| a | First | done | acme/app#7 | no |  |  |  |  |",
        "| b | Second | DROPPED | acme/app#7 | no |  |  |  |  |",
        "| c | Third | done | acme/app#8 | no |  |  |  |  |",
        "| d | Fourth | pending | acme/app#7 | no |  |  |  |  |",
      ]),
    },
    home: {
      ".forge-states.json": cache({
        "acme/app": { "7": { state: "open" }, "8": { state: "closed" } },
      }),
    },
  }),
  close("formats more than three cached open refs after marked and retired advisories", {
    files: {
      "p.md": plan([
        "| a | One | pending | acme/app#1 | no |  |  |  |  |",
        "| b | Two | done | acme/app#2 | no |  |  |  |  |",
        "| c | Three | done | acme/app#3 | no |  |  |  |  |",
        "| d | Four | done | acme/app#4 | no |  |  |  |  |",
        "| e | Five | done | acme/app#5 | no |  |  |  |  |",
      ]),
      "p.md.dispatch.json": JSON.stringify({
        [`launch-${"1".repeat(32)}`]: { item: "a", step: "build", state: "pending" },
      }),
    },
    home: {
      ".forge-states.json": cache({
        "acme/app": {
          "2": { state: "open" },
          "3": { state: "open" },
          "4": { state: "open" },
          "5": { state: "open" },
        },
      }),
    },
  }),
  close("resolves bare ref via plan Repo field", {
    files: {
      "p.md": plan(
        ["| a | One | done | #7 | no |  |  |  |  |"],
        ["Owner thread: t-1", "Repo: acme/app"],
      ),
    },
    home: { ".forge-states.json": cache({ "acme/app": { "7": { state: "open" } } }) },
  }),
  close("resolves bare ref via board.default_repo", {
    files: { "p.md": plan(["| a | One | done | #7 | no |  |  |  |  |"]) },
    home: {
      "assets.yaml": "preferences:\n  board:\n    default_repo: acme/app\n",
      ".forge-states.json": cache({ "acme/app": { "7": { state: "open" } } }),
    },
  }),
  close("respects board.forge_batch_size on range refs", {
    files: { "p.md": plan(["| a | One | done | acme/app#1-3 | no |  |  |  |  |"]) },
    home: {
      "assets.yaml": "preferences:\n  board:\n    forge_batch_size: 2\n",
      ".forge-states.json": cache({ "acme/app": { "2": { state: "open" } } }),
    },
  }),
  close("falls back to default batch size for float forge_batch_size", {
    files: { "p.md": plan(["| a | One | done | acme/app#1-3 | no |  |  |  |  |"]) },
    home: {
      "assets.yaml": "preferences:\n  board:\n    forge_batch_size: 2.0\n",
      ".forge-states.json": cache({ "acme/app": { "2": { state: "open" } } }),
    },
  }),
  close("handles explicit missing evidence_store command in auto mode", {
    home: { "assets.yaml": "preferences: {evidence_store: {command: missing-store}}\n" },
  }),
  close("handles quoted missing evidence_store command in auto mode", {
    home: { "assets.yaml": "preferences: {evidence_store: {command: \"'quoted-missing' arg\"}}\n" },
  }),
  close("handles invalid evidence_store settings without stderr", {
    home: {
      "assets.yaml": "preferences: {evidence_store: {enabled: true, unknown_key: 1}}\n",
    },
  }),
  close("handles non-map evidence_store without stderr", {
    home: { "assets.yaml": "preferences: {evidence_store: true}\n" },
  }),
  close("reports missing store command on stderr when enabled is true", {
    home: {
      "assets.yaml": "preferences: {evidence_store: {enabled: true, command: missing-store}}\n",
    },
  }),
  close("skips evidence_store stderr on already-closed plan", {
    files: {
      "p.md": plan(
        ["| a | One | done | #1 | no |  |  |  |  |"],
        ["Owner thread: t-1", "<!-- orch:closed 2026-01-02T03:04:05+00:00 -->"],
      ),
    },
    home: {
      "assets.yaml": "preferences: {evidence_store: {enabled: true, command: missing-store}}\n",
    },
  }),
  close("keeps open-ref advisory with JSON integer beyond 2**53", {
    home: {
      ".forge-states.json": '{"acme/app":{"7":{"state":"open","id":9007199254740993}}}',
    },
  }),
  close("keeps open-ref advisory with 600-level nested unused property", {
    home: {
      ".forge-states.json":
        '{"acme/app":{"7":{"state":"open","deep":' + "[".repeat(600) + "]".repeat(600) + "}}}",
    },
  }),
  close("keeps open-ref advisory with non-finite JSON literals (R2-2)", {
    home: {
      ".forge-states.json":
        '{"acme/app":{"7":{"state":"open","a":NaN,"b":Infinity,"c":-Infinity,"s":"NaN"}}}',
    },
  }),
  close("matches shutil.which on ./missing/../mock-store when missing does not exist", {
    home: {
      "assets.yaml":
        "preferences: {evidence_store: {enabled: true, command: ./missing/../mock-store}}\n",
    },
    setup: (work) =>
      writeFileSync(join(work, "mock-store"), "#!/bin/sh\nexit 0\n", { mode: 0o755 }),
  }),
  close("matches shutil.which on trailing slash ./mock-store/", {
    home: {
      "assets.yaml": "preferences: {evidence_store: {enabled: true, command: ./mock-store/}}\n",
    },
    setup: (work) =>
      writeFileSync(join(work, "mock-store"), "#!/bin/sh\nexit 0\n", { mode: 0o755 }),
  }),
  close("defers on ./bin/../mock-store through symlinked bin", {
    home: {
      "assets.yaml":
        "preferences: {evidence_store: {enabled: true, command: ./bin/../mock-store}}\n",
    },
    setup: (work) => {
      mkdirSync(join(work, "some/real"), { recursive: true });
      symlinkSync("some/real", join(work, "bin"));
      writeFileSync(join(work, "some/mock-store"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    },
    defers: true,
  }),
];

for (const spec of cases)
  await test(spec.name, { timeout: PROCESS_HANG_TIMEOUT_MS }, () => compare(spec));

await test("disabled evidence_store handles natively even with swarmready on PATH", () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "close-ev-")));
  const [home, work, tools] = [join(dir, "home"), join(dir, "work"), join(dir, "tools")];
  mkdirSync(home);
  mkdirSync(work);
  mkdirSync(tools);
  writeFileSync(join(work, "p.md"), plan(["| a | One | done | #1 | no |  |  |  |  |"]));
  writeFileSync(join(home, "assets.yaml"), "preferences: {evidence_store: {enabled: false}}\n");
  writeFileSync(join(tools, "swarmready"), `#!/bin/sh\ntouch ${join(dir, "ran")}\n`, {
    mode: 0o755,
  });
  try {
    const res = runPlansReopen(["close", "p.md", "--note", "Done", ...NOW], {
      cwd: work,
      assetsPath: join(home, "assets.yaml"),
      home,
      repoRoot: work,
      env: { PATH: `${tools}:${pythonDir}:/bin` },
    });
    assert.equal(res.status, "handled", JSON.stringify(res));
    assert.equal(res.exitCode, 0, res.stderr);
    assert.equal(res.stderr, "");
    assert.ok(!existsSync(join(dir, "ran")));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

await test("already-closed plan handles natively even with swarmready on PATH", () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "close-ev-closed-")));
  const [home, work, tools] = [join(dir, "home"), join(dir, "work"), join(dir, "tools")];
  mkdirSync(home);
  mkdirSync(work);
  mkdirSync(tools);
  writeFileSync(
    join(work, "p.md"),
    plan(
      ["| a | One | done | #1 | no |  |  |  |  |"],
      ["Owner thread: t-1", "<!-- orch:closed 2026-01-02T03:04:05+00:00 -->"],
    ),
  );
  writeFileSync(join(tools, "swarmready"), `#!/bin/sh\ntouch ${join(dir, "ran")}\n`, {
    mode: 0o755,
  });
  try {
    const res = runPlansReopen(["close", "p.md", "--note", "Done", ...NOW], {
      cwd: work,
      assetsPath: join(home, "assets.yaml"),
      home,
      repoRoot: work,
      env: { PATH: `${tools}:${pythonDir}:/bin` },
    });
    assert.equal(res.status, "handled", JSON.stringify(res));
    assert.equal(res.exitCode, 0, res.stderr);
    assert.equal(res.stderr, "");
    assert.ok(!existsSync(join(dir, "ran")));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

await test("FIFO forge cache is treated as empty without hanging", () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "close-fifo-")));
  const [home, work] = [join(dir, "home"), join(dir, "work")];
  mkdirSync(home);
  mkdirSync(work);
  writeFileSync(join(work, "p.md"), plan(["| a | One | done | acme/app#7 | no |  |  |  |  |"]));
  execFileSync("mkfifo", [join(home, ".forge-states.json")]);
  try {
    const res = runPlansReopen(["close", "p.md", "--note", "Done", ...NOW], {
      cwd: work,
      assetsPath: join(home, "assets.yaml"),
      home,
      repoRoot: work,
      env: { PATH: `${pythonDir}:/bin` },
    });
    assert.equal(res.status, "handled", JSON.stringify(res));
    assert.equal(res.exitCode, 0, res.stderr);
    assert.equal(res.stdout, "action: none; plan closed\n");
    assert.equal(res.stderr, "");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

await test("PATH=bin/.. finds mock-store through symlinked bin and defers", () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "close-which-")));
  const [home, work] = [join(dir, "home"), join(dir, "work")];
  mkdirSync(join(work, "some/real"), { recursive: true });
  mkdirSync(home);
  symlinkSync("some/real", join(work, "bin"));
  writeFileSync(join(work, "some/mock-store"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  writeFileSync(join(work, "p.md"), plan(["| a | One | done | #1 | no |  |  |  |  |"]));
  writeFileSync(
    join(home, "assets.yaml"),
    "preferences: {evidence_store: {enabled: true, command: mock-store}}\n",
  );
  try {
    const res = runPlansReopen(["close", "p.md", "--note", "Done", ...NOW], {
      cwd: work,
      assetsPath: join(home, "assets.yaml"),
      home,
      repoRoot: work,
      env: { PATH: `bin/..:${pythonDir}:/bin` },
    });
    assert.equal(res.status, "defer", JSON.stringify(res));
    assert.ok(!existsSync(join(work, "p.md.items.lock.sqlite")));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

function runWithLockHook(
  work: string,
  home: string,
  inject: string,
): {
  status: string;
  exitCode?: number;
  stdout?: string;
  stderr?: string;
  reason?: string;
} {
  const lockUrl = new URL("../../plan-catalog/lock.ts", import.meta.url).href;
  const entryUrl = new URL("./entry.ts", import.meta.url).href;
  const hook =
    `import { registerHooks } from "node:module";\n` +
    `registerHooks({ load(url, ctx, next) {\n` +
    `  if (url === ${JSON.stringify(lockUrl)}) {\n` +
    `    const loaded = next(url, ctx);\n` +
    `    const src = String(loaded.source)\n` +
    `      .replace("return holdLockDb(lockPath).release;", ${JSON.stringify(inject)})\n` +
    `      .replace("import process", "import { writeFileSync } from 'node:fs'; import process");\n` +
    `    return { ...loaded, source: src };\n` +
    `  }\n` +
    `  return next(url, ctx);\n` +
    `} });\n` +
    `const { runPlansReopen } = await import(${JSON.stringify(entryUrl)});\n` +
    `const res = runPlansReopen(${JSON.stringify(["close", "p.md", "--note", "Done", ...NOW])}, {\n` +
    `  cwd: ${JSON.stringify(work)}, assetsPath: ${JSON.stringify(join(home, "assets.yaml"))},\n` +
    `  home: ${JSON.stringify(home)}, repoRoot: ${JSON.stringify(work)}, env: { PATH: ${JSON.stringify(`${pythonDir}:/bin`)} },\n` +
    `});\n` +
    `console.log(JSON.stringify(res));\n`;
  const out = execFileSync(process.execPath, ["--input-type=module", "-e", hook], {
    encoding: "utf8",
  });
  return JSON.parse(out.trim()) as {
    status: string;
    exitCode?: number;
    stdout?: string;
    stderr?: string;
    reason?: string;
  };
}

await test("store appearing after lock defers before write and Python fallback matches Python-only (R2-1)", () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "close-race-")));
  const makeBox = (label: string) => {
    const [home, work] = [join(dir, label, "home"), join(dir, label, "work")];
    mkdirSync(home, { recursive: true });
    mkdirSync(work, { recursive: true });
    writeFileSync(join(work, "p.md"), plan(["| a | One | done | #1 | no |  |  |  |  |"]));
    writeFileSync(
      join(home, "assets.yaml"),
      "preferences: {evidence_store: {enabled: true, command: ./mock-store}}\n",
    );
    return { home, work };
  };
  const tsBox = makeBox("ts");
  const pyBox = makeBox("py");
  const storeScript = "#!/bin/sh\necho ran >> ran.txt\nexit 0\n";
  const inject =
    `const rel = holdLockDb(lockPath).release; ` +
    `writeFileSync(${JSON.stringify(join(tsBox.work, "mock-store"))}, ${JSON.stringify(storeScript)}, { mode: 0o755 }); ` +
    `return rel;`;
  const pyScript = new URL(
    "../../../../skills/agent-orchestration/scripts/orch.py",
    import.meta.url,
  ).pathname;
  const runPy = (box: { home: string; work: string }) =>
    spawnSync("python3", [pyScript, "plan", "close", "p.md", "--note", "Done", ...NOW], {
      cwd: box.work,
      encoding: "utf8",
      env: {
        PATH: `${pythonDir}:/bin`,
        HOME: box.home,
        AGENT_ORCHESTRATION_ASSETS: join(box.home, "assets.yaml"),
        _AO_HANDED_OFF: "1",
      },
    });
  try {
    const initialPlan = readFileSync(join(tsBox.work, "p.md"), "utf8");
    const res = runWithLockHook(tsBox.work, tsBox.home, inject);
    assert.equal(res.status, "defer", JSON.stringify(res));
    assert.equal(res.reason, "an evidence store may be on PATH");
    assert.equal(readFileSync(join(tsBox.work, "p.md"), "utf8"), initialPlan);
    assert.ok(!existsSync(join(tsBox.work, "ran.txt")));
    assert.ok(existsSync(join(tsBox.work, "p.md.items.lock.sqlite")));

    writeFileSync(join(pyBox.work, "mock-store"), storeScript, { mode: 0o755 });
    const fallback = runPy(tsBox);
    const pyOnly = runPy(pyBox);
    assert.equal(fallback.status, 0, fallback.stderr);
    assert.equal(fallback.status, pyOnly.status);
    assert.equal(fallback.stdout, pyOnly.stdout);
    assert.equal(fallback.stderr, pyOnly.stderr);
    assert.equal(fallback.stderr, "evidence: stored\n");
    assert.equal(
      readFileSync(join(tsBox.work, "p.md"), "utf8"),
      readFileSync(join(pyBox.work, "p.md"), "utf8"),
    );
    assert.equal(readFileSync(join(tsBox.work, "ran.txt"), "utf8"), "ran\n");
    assert.equal(
      readFileSync(join(tsBox.work, "ran.txt"), "utf8"),
      readFileSync(join(pyBox.work, "ran.txt"), "utf8"),
    );
    assert.ok(existsSync(join(pyBox.work, "p.md.items.lock.sqlite")));
    assert.equal(
      readdirSync(join(tsBox.home, "evidence-store")).filter((f) => f.endsWith(".receipt")).length,
      1,
    );
    assert.equal(
      readdirSync(join(pyBox.home, "evidence-store")).filter((f) => f.endsWith(".receipt")).length,
      1,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

await test("plan reopened before lock re-evaluates store readiness (R2-1)", () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "close-reopen-")));
  const openText = plan(["| a | One | done | #1 | no |  |  |  |  |"]);
  const closedText = plan(
    ["| a | One | done | #1 | no |  |  |  |  |"],
    ["Owner thread: t-1", "<!-- orch:closed 2026-01-02T03:04:05+00:00 -->"],
  );
  const setup = (label: string, withStore: boolean) => {
    const [home, work] = [join(dir, label, "home"), join(dir, label, "work")];
    mkdirSync(home, { recursive: true });
    mkdirSync(work, { recursive: true });
    writeFileSync(join(work, "p.md"), closedText);
    writeFileSync(
      join(home, "assets.yaml"),
      "preferences: {evidence_store: {enabled: true, command: ./mock-store}}\n",
    );
    if (withStore)
      writeFileSync(join(work, "mock-store"), "#!/bin/sh\necho ran >> ran.txt\nexit 0\n", {
        mode: 0o755,
      });
    return { home, work };
  };
  try {
    const withExec = setup("exec", true);
    const reopenExec =
      `const rel = holdLockDb(lockPath).release; ` +
      `writeFileSync(${JSON.stringify(join(withExec.work, "p.md"))}, ${JSON.stringify(openText)}); ` +
      `return rel;`;
    const r1 = runWithLockHook(withExec.work, withExec.home, reopenExec);
    assert.equal(r1.status, "defer", JSON.stringify(r1));
    assert.equal(readFileSync(join(withExec.work, "p.md"), "utf8"), openText);
    assert.ok(!existsSync(join(withExec.work, "ran.txt")));

    const noExec = setup("missing", false);
    const reopenMissing =
      `const rel = holdLockDb(lockPath).release; ` +
      `writeFileSync(${JSON.stringify(join(noExec.work, "p.md"))}, ${JSON.stringify(openText)}); ` +
      `return rel;`;
    const r2 = runWithLockHook(noExec.work, noExec.home, reopenMissing);
    assert.equal(r2.status, "handled", JSON.stringify(r2));
    assert.equal(r2.exitCode, 0, JSON.stringify(r2));
    assert.equal(r2.stderr, "evidence: store command not found\n");
    assert.ok(readFileSync(join(noExec.work, "p.md"), "utf8").includes("<!-- orch:closed"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

await test("executable FIFO store path defers read-only matching shutil.which (R3-3)", () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "close-fifo-store-")));
  const [home, work] = [join(dir, "home"), join(dir, "work")];
  mkdirSync(home);
  mkdirSync(work);
  writeFileSync(join(work, "p.md"), plan(["| a | One | done | #1 | no |  |  |  |  |"]));
  writeFileSync(
    join(home, "assets.yaml"),
    "preferences: {evidence_store: {enabled: true, command: ./mock-store}}\n",
  );
  execFileSync("mkfifo", [join(work, "mock-store")]);
  chmodSync(join(work, "mock-store"), 0o755);
  try {
    const res = runPlansReopen(["close", "p.md", "--note", "Done", ...NOW], {
      cwd: work,
      assetsPath: join(home, "assets.yaml"),
      home,
      repoRoot: work,
      env: { PATH: `${pythonDir}:/bin` },
    });
    assert.equal(res.status, "defer", JSON.stringify(res));
    assert.equal(res.reason, "an evidence store may be on PATH");
    assert.ok(!existsSync(join(work, "p.md.items.lock.sqlite")));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

await test("chmod 755 right before markWrite defers without plan write and Python fallback matches (R3-1)", () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "close-r3-1-")));
  const makeBox = (label: string) => {
    const [home, work] = [join(dir, label, "home"), join(dir, label, "work")];
    mkdirSync(home, { recursive: true });
    mkdirSync(work, { recursive: true });
    writeFileSync(join(work, "p.md"), plan(["| a | One | pending | #1 | no |  |  |  |  |"]));
    writeFileSync(
      join(home, "assets.yaml"),
      "preferences: {evidence_store: {enabled: true, command: ./mock-store}}\n",
    );
    writeFileSync(join(work, "mock-store"), "#!/bin/sh\necho ran >> ran.txt\nexit 0\n", {
      mode: 0o644,
    });
    return { home, work };
  };
  const tsBox = makeBox("ts");
  const pyBox = makeBox("py");
  const filesUrl = new URL("../../plan-catalog/files.ts", import.meta.url).href;
  const entryUrl = new URL("./entry.ts", import.meta.url).href;
  const hook =
    `import { registerHooks } from "node:module";\n` +
    `registerHooks({ load(url, ctx, next) {\n` +
    `  if (url === ${JSON.stringify(filesUrl)}) {\n` +
    `    const loaded = next(url, ctx);\n` +
    `    const src = String(loaded.source)\n` +
    `      .replace("const current = readStable(path, readBytes);", "chmodSync(" + ${JSON.stringify(JSON.stringify(join(tsBox.work, "mock-store")))} + ", 0o755); const current = readStable(path, readBytes);")\n` +
    `      .replace("closeSync,", "chmodSync, closeSync,");\n` +
    `    return { ...loaded, source: src };\n` +
    `  }\n` +
    `  return next(url, ctx);\n` +
    `} });\n` +
    `const { runPlansReopen } = await import(${JSON.stringify(entryUrl)});\n` +
    `const res = runPlansReopen(${JSON.stringify(["close", "p.md", "--note", "Done", ...NOW])}, {\n` +
    `  cwd: ${JSON.stringify(tsBox.work)}, assetsPath: ${JSON.stringify(join(tsBox.home, "assets.yaml"))},\n` +
    `  home: ${JSON.stringify(tsBox.home)}, repoRoot: ${JSON.stringify(tsBox.work)}, env: { PATH: ${JSON.stringify(`${pythonDir}:/bin`)} },\n` +
    `});\n` +
    `console.log(JSON.stringify(res));\n`;
  const pyScript = new URL(
    "../../../../skills/agent-orchestration/scripts/orch.py",
    import.meta.url,
  ).pathname;
  const runPy = (box: { home: string; work: string }) =>
    spawnSync("python3", [pyScript, "plan", "close", "p.md", "--note", "Done", ...NOW], {
      cwd: box.work,
      encoding: "utf8",
      env: {
        PATH: `${pythonDir}:/bin`,
        HOME: box.home,
        AGENT_ORCHESTRATION_ASSETS: join(box.home, "assets.yaml"),
        _AO_HANDED_OFF: "1",
      },
    });
  try {
    const initialPlan = readFileSync(join(tsBox.work, "p.md"), "utf8");
    const out = execFileSync(process.execPath, ["--input-type=module", "-e", hook], {
      encoding: "utf8",
    });
    const res = JSON.parse(out.trim()) as { status: string; reason?: string };
    assert.equal(res.status, "defer", out);
    assert.equal(res.reason, "an evidence store may be on PATH");
    assert.equal(readFileSync(join(tsBox.work, "p.md"), "utf8"), initialPlan);
    assert.ok(!existsSync(join(tsBox.work, "ran.txt")));
    assert.equal(readdirSync(tsBox.work).filter((f) => f.startsWith(".orch-plan-")).length, 0);

    chmodSync(join(pyBox.work, "mock-store"), 0o755);
    const fallback = runPy(tsBox);
    const pyOnly = runPy(pyBox);
    assert.equal(fallback.status, 0, fallback.stderr);
    assert.equal(fallback.status, pyOnly.status);
    assert.equal(fallback.stdout, pyOnly.stdout);
    assert.equal(fallback.stderr, pyOnly.stderr);
    assert.equal(fallback.stderr, "evidence: stored\n");
    assert.equal(
      readFileSync(join(tsBox.work, "p.md"), "utf8"),
      readFileSync(join(pyBox.work, "p.md"), "utf8"),
    );
    assert.equal(readFileSync(join(tsBox.work, "ran.txt"), "utf8"), "ran\n");
    assert.equal(
      readdirSync(join(tsBox.home, "evidence-store")).filter((f) => f.endsWith(".receipt")).length,
      1,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
