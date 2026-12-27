import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { SKILL_COMMAND } from "../skill-dir.ts";
import { runPorted, type Dispatch, type WireOptions } from "./wire.ts";
import { markWrite, resetWrite, withBeforeWrite, writeGuard, writeTarget } from "./wrote.ts";

const enc = new TextEncoder();
const tsAssets = () => enc.encode("preferences:\n  runtime:\n    engine: ts\n");

function makeOptions(
  dispatch: Dispatch,
  over: Partial<WireOptions> = {},
): { options: WireOptions; out: () => string; err: () => string } {
  let stdout = "";
  let stderr = "";
  const options: WireOptions = {
    native: false,
    node: true,
    env: { HOME: "/nonexistent", PATH: "" },
    cwd: "/work",
    read: tsAssets,
    load: () => Promise.resolve(dispatch),
    stdout: (text) => {
      stdout += text;
    },
    stderr: (text) => {
      stderr += text;
    },
    ...over,
  };
  return { options, out: () => stdout, err: () => stderr };
}

await test("write guard stops defer and throws after markWrite, and resets between calls", async () => {
  const path = "/tmp/my plan/p'1.md";
  const deferAfter = makeOptions(() => {
    markWrite(path);
    return { status: "defer", reason: "handler failed: late" };
  });
  assert.equal(await runPorted(["item", "p.md", "a"], deferAfter.options), 1);
  assert.equal(deferAfter.out(), "");
  assert.equal(deferAfter.err().startsWith("error: engine failed after writing "), true);
  assert.equal(
    deferAfter.err().includes(`action: run cat '/tmp/my plan/p'"'"'1.md' to check`),
    true,
    deferAfter.err(),
  );

  markWrite("/tmp/private-copy/p.md");
  const deferBefore = makeOptions(() => ({ status: "defer", reason: "repeated flag" }));
  assert.equal(await runPorted(["item", "p.md", "a"], deferBefore.options), undefined);
  assert.equal(deferBefore.out(), "");
  assert.equal(deferBefore.err(), "");
});

await test("wire checks write flag on both run === undefined and rethrow paths", async () => {
  const shadowOnly = makeOptions(
    () => {
      markWrite("/tmp/ledger.jsonl");
      throw new Error("boom after write");
    },
    {
      env: { HOME: "/nonexistent", AO_ENGINE: "hybrid", AO_ENGINE_SHADOW: "1" },
      read: () => undefined,
      proven: new Set(),
      random: () => 0,
      python: () => {
        throw new Error("Python must never be called");
      },
    },
  );
  assert.equal(await runPorted(["classify"], shadowOnly.options), 1);
  assert.equal(shadowOnly.err().startsWith("error: "), true, shadowOnly.err());
  assert.equal(
    shadowOnly.err().includes("action: run tail -n 5 /tmp/ledger.jsonl"),
    true,
    shadowOnly.err(),
  );

  const answeredThrow = makeOptions(() => {
    markWrite("/tmp/ledger.jsonl");
    throw new Error("raw stack must not escape");
  });
  assert.equal(await runPorted(["select"], answeredThrow.options), 1);
  assert.equal(answeredThrow.out(), "");
  assert.equal(
    answeredThrow.err().includes("action: run tail -n 5 /tmp/ledger.jsonl"),
    true,
    answeredThrow.err(),
  );

  const preWriteThrow = makeOptions(() => {
    throw new Error("pre-write boom");
  });
  await assert.rejects(runPorted(["select"], preWriteThrow.options), { message: "pre-write boom" });
});

await test("shadow comparison blocks Python if handler wrote, and allows read-only comparison", async () => {
  let pythonCalls = 0;
  const writingShadow = makeOptions(
    () => {
      markWrite("/tmp/p.md");
      return { status: "handled", exitCode: 0, stdout: "ok\n", stderr: "" };
    },
    {
      env: { HOME: "/nonexistent", AO_ENGINE: "hybrid", AO_ENGINE_SHADOW: "1" },
      read: () => undefined,
      proven: new Set(["classify"]),
      random: () => 0,
      python: () => {
        pythonCalls++;
        return { code: 0, stdout: Buffer.from("ok\n"), stderr: Buffer.alloc(0) };
      },
    },
  );
  assert.equal(await runPorted(["classify"], writingShadow.options), 1);
  assert.equal(pythonCalls, 0);

  const readOnlyShadow = makeOptions(
    () => ({ status: "handled", exitCode: 0, stdout: "ok\n", stderr: "" }),
    {
      env: { HOME: "/nonexistent", AO_ENGINE: "hybrid", AO_ENGINE_SHADOW: "1" },
      read: () => undefined,
      proven: new Set(["classify"]),
      random: () => 0,
      python: () => {
        pythonCalls++;
        return { code: 0, stdout: Buffer.from("ok\n"), stderr: Buffer.alloc(0) };
      },
    },
  );
  assert.equal(await runPorted(["classify"], readOnlyShadow.options), 0);
  assert.equal(pythonCalls, 1);
});

await test("once-a-day note fires only on handler failed, never on expected defer", async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "ao-fnote-")));
  const env = { HOME: join(dir, "home"), XDG_STATE_HOME: join(dir, "state") };
  try {
    const expected = makeOptions(() => ({ status: "defer", reason: "repeated flag" }), { env });
    assert.equal(await runPorted(["item", "p.md", "a"], expected.options), undefined);
    assert.equal(expected.err(), "");

    const first = makeOptions(() => ({ status: "defer", reason: "handler failed: boom" }), { env });
    assert.equal(await runPorted(["item", "p.md", "a"], first.options), undefined);
    assert.equal(first.err().startsWith("note: "), true, first.err());
    assert.equal(
      first.err().includes("preferences.runtime.slice_overrides.item: python"),
      true,
      first.err(),
    );

    const second = makeOptions(() => ({ status: "defer", reason: "handler failed: boom" }), {
      env,
    });
    assert.equal(await runPorted(["item", "p.md", "a"], second.options), undefined);
    assert.equal(second.err(), "");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

await test("writeGuard fallback messages stay single-line and runnable", () => {
  resetWrite();
  assert.equal(writeGuard(["log"]), undefined);
  markWrite("/tmp/a\nb.jsonl");
  const msg = writeGuard(["log"]) ?? "";
  assert.equal(msg.split("\n").filter(Boolean).length, 2);
  resetWrite();
  markWrite();
  assert.equal((writeGuard(["log"]) ?? "").includes("orch.py history --last 5"), true);
  resetWrite();
});

/** The action line `writeGuard` gives `argv` after a write to `path`. */
function actionAfter(argv: string[], path: string): string {
  resetWrite();
  markWrite(path);
  const line = (writeGuard(argv) ?? "").split("\n")[1] ?? "";
  resetWrite();
  return line;
}
const landed = (check: string, command: string): string =>
  `action: run ${check} to check whether the write landed before repeating ${command}`;

// Each case gets an assets file named other than assets.yaml, reached through a link, with a quote
// to escape.
type Box = { real: string; link: string; checked: string };
const named = "/tmp/ao cfg/assets.yaml";
const byName = `${SKILL_COMMAND} check --assets '/tmp/ao cfg/assets.yaml'`;
const guardCases: [
  string,
  (b: Box) => [argv: string[], path: string, line: string, env?: string],
][] = [
  [
    "--assets names the file through a link",
    (b) => [["followups", "--assets", b.link], b.real, landed(b.checked, "followups")],
  ],
  [
    "--assets= names the file",
    (b) => [["probe", `--assets=${b.real}`], b.real, landed(b.checked, "probe")],
  ],
  [
    "the assets path names the file",
    (b) => [["exhaust"], b.real, landed(b.checked, "exhaust"), b.link],
  ],
  ["a file named assets.yaml", () => [["failure"], named, landed(byName, "failure")]],
  [
    "a file named assets.yaml under a ledger command",
    () => [["select"], named, landed(byName, "select")],
  ],
  [
    "a plan keeps cat",
    () => [["item", "p.md", "a"], "/tmp/my plan/p.md", landed("cat '/tmp/my plan/p.md'", "item")],
  ],
  [
    "another YAML file keeps cat",
    (b) => [
      ["followups", "--assets", b.link],
      "/tmp/other.yaml",
      landed("cat /tmp/other.yaml", "followups"),
    ],
  ],
  [
    "a ledger keeps tail",
    () => [["log"], "/tmp/a b/ledger.jsonl", landed("tail -n 5 '/tmp/a b/ledger.jsonl'", "log")],
  ],
];
await test("action lines name the command as SKILL.md does", () => {
  assert.equal(SKILL_COMMAND, "scripts/orch");
});
for (const [name, shape] of guardCases)
  await test(`write guard after an assets write: ${name}`, () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "guard assets-")));
    const saved = process.env.AGENT_ORCHESTRATION_ASSETS;
    try {
      const real = join(dir, "my's.yaml");
      const link = join(dir, "link.yml");
      writeFileSync(real, "providers: []\n");
      symlinkSync(real, link);
      const checked = `${SKILL_COMMAND} check --assets '${dir}/my'"'"'s.yaml'`;
      const [argv, path, line, env] = shape({ real, link, checked });
      process.env.AGENT_ORCHESTRATION_ASSETS = env ?? join(dir, "absent.yaml");
      assert.equal(actionAfter(argv, path), line);
    } finally {
      if (saved === undefined) delete process.env.AGENT_ORCHESTRATION_ASSETS;
      else process.env.AGENT_ORCHESTRATION_ASSETS = saved;
      rmSync(dir, { recursive: true, force: true });
    }
  });

await test("write guard after an assets write: the default assets path names the file", () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "guard assets-")));
  const saved = { assets: process.env.AGENT_ORCHESTRATION_ASSETS, home: process.env.HOME };
  try {
    const real = join(dir, "my's.yaml");
    writeFileSync(real, "providers: []\n");
    mkdirSync(join(dir, ".config/agent-orchestration"), { recursive: true });
    symlinkSync(real, join(dir, ".config/agent-orchestration/assets.yaml"));
    delete process.env.AGENT_ORCHESTRATION_ASSETS;
    process.env.HOME = dir;
    const checked = `${SKILL_COMMAND} check --assets '${dir}/my'"'"'s.yaml'`;
    assert.equal(actionAfter(["exhaust"], real), landed(checked, "exhaust"));
  } finally {
    if (saved.assets === undefined) delete process.env.AGENT_ORCHESTRATION_ASSETS;
    else process.env.AGENT_ORCHESTRATION_ASSETS = saved.assets;
    if (saved.home === undefined) delete process.env.HOME;
    else process.env.HOME = saved.home;
    rmSync(dir, { recursive: true, force: true });
  }
});

await test("the reservation hook survives guard resets and is scoped to one invocation", () => {
  let calls = 0;
  const hook = () => {
    calls++;
  };
  withBeforeWrite(hook, () => {
    resetWrite();
    markWrite();
    assert.equal(calls, 1);
    resetWrite();
    markWrite();
  });
  const abort = new Error("abort");
  withBeforeWrite(
    () => {
      calls++;
      throw abort;
    },
    () => {
      resetWrite();
      assert.throws(markWrite, abort);
      assert.throws(markWrite, abort);
      assert.equal(writeGuard([]), undefined);
    },
  );
  withBeforeWrite(hook, () => undefined);
  markWrite();
  assert.equal(calls, 2);
  resetWrite();
});

await test("a named target is visible only after reservation and until reset", () => {
  resetWrite();
  const path = "/plans/harvest.md";
  assert.equal(writeTarget(), undefined);
  withBeforeWrite(
    () => assert.equal(writeTarget(), undefined),
    () => markWrite(path),
  );
  assert.equal(writeTarget(), path);
  resetWrite();
  assert.equal(writeTarget(), undefined);
  const abort = new Error("abort");
  assert.throws(
    () =>
      withBeforeWrite(
        () => {
          throw abort;
        },
        () => markWrite(path),
      ),
    abort,
  );
  assert.equal(writeTarget(), undefined);
});
