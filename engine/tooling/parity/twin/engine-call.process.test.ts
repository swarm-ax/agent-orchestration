// #617 twin replay T2: the engine side of the twin decides as the CLI does. For each listed form,
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";

// `engine-call.ts` (what the replay runs in the engine's box) and `src/cli.ts` run with the same
// home, folder and environment, and a `python3` on PATH that only leaves a mark. The engine defers
// exactly where the CLI runs Python, it never runs Python itself (not even on a `review-round` the
// CLI follows with Python), and where it answers, the CLI prints the same output with the same exit
// code.
import { PROCESS_HANG_TIMEOUT_MS } from "../../process-timeout.fixture.ts";
import { testCliEntry } from "../../test-cli-entry.ts";
import { ENGINE_CALL } from "./engine-call.ts";
import { Normalizer } from "./normalize.ts";

const CLI = testCliEntry();
const FORMS = join(import.meta.dirname, "../../../src/slice-router/host-shape/must-answer.json");

interface Form {
  readonly args: readonly string[];
  readonly expect: string;
}

const ASSETS = "version: 1\nupdated: 2026-11-20T09:00:00+00:00\npreferences: {}\nproviders: []\n";

/** Runs a script under `top`, each from a fresh home (with `assets` when given) and folder, with
 *  `extra` in its environment and a `python3` that only leaves a mark; and whether it ran Python. */
function runner(
  top: string,
  extra: Readonly<Record<string, string>>,
  assets?: string,
  workName = "work",
) {
  const shims = join(top, "shims");
  mkdirSync(shims);
  writeFileSync(join(shims, "python3"), '#!/bin/sh\necho ran >> "$TWIN_MARK"\nexit 0\n');
  chmodSync(join(shims, "python3"), 0o755);
  const [home, work, mark] = [join(top, "home"), join(top, workName), join(top, "mark")];
  const env = {
    HOME: home,
    PATH: `${shims}:${dirname(process.execPath)}:/usr/bin:/bin`,
    LANG: "C.UTF-8",
    AO_ENGINE: "ts",
    TWIN_MARK: mark,
    ...extra,
  };
  return (script: string, args: readonly string[]) => {
    for (const folder of [home, work]) {
      rmSync(folder, { recursive: true, force: true });
      mkdirSync(folder);
    }
    if (assets !== undefined) {
      mkdirSync(join(home, ".config", "agent-orchestration"), { recursive: true });
      writeFileSync(join(home, ".config", "agent-orchestration", "assets.yaml"), assets);
    }
    rmSync(mark, { force: true });
    const done = spawnSync(process.execPath, [script, ...args], {
      cwd: work,
      env,
      encoding: "utf8",
      timeout: PROCESS_HANG_TIMEOUT_MS,
    });
    assert.equal(done.signal, null, "the run finished");
    return { done, python: existsSync(mark) };
  };
}

void test("the engine's twin defers exactly where the CLI runs Python", () => {
  const checkHelp = JSON.stringify(["check", "--help"]);
  const forms = (JSON.parse(readFileSync(FORMS, "utf8")) as Form[]).filter(({ args, expect }) => {
    if (expect === "retired") return false;
    const key = JSON.stringify(args);
    const firstByte = createHash("sha256").update(key).digest().readUInt8(0);
    return key === checkHelp || firstByte % 4 === 0;
  });
  assert.ok(
    forms.some(({ args }) => JSON.stringify(args) === checkHelp),
    "sample check --help",
  );
  assert.ok(forms.length >= 70, "keep at least the original sample size");
  const top = mkdtempSync(join(tmpdir(), "ao-twin-cli-"));
  try {
    const run = runner(top, { AO_NO_DAEMON: "1" });
    const seen = { deferred: 0, answered: 0 };
    for (const { args } of forms) {
      const start = Date.now();
      const twin = run(ENGINE_CALL, [JSON.stringify(args)]);
      assert.equal(twin.python, false, `the twin ran Python: ${args[0]}`);
      const engine = JSON.parse(twin.done.stdout) as {
        deferred: boolean;
        exit: number | null;
        stdout: string;
        stderr: string;
      };
      const cli = run(CLI, args);
      const times = new Normalizer({ start, end: Date.now() }, new Set());
      // operator-turn acquire prints a fresh random token on each run.
      const text = (out: string) =>
        times.text(out).replaceAll(/^token: \S+$/gmu, "token: <random>");
      assert.equal(cli.python, engine.deferred, `${args[0]}: the same decision`);
      if (engine.deferred) seen.deferred++;
      else {
        seen.answered++;
        assert.equal(cli.done.status, engine.exit, `${args[0]}: the same exit code`);
        assert.equal(text(cli.done.stdout), text(engine.stdout), `${args[0]}: the same answer`);
        assert.equal(text(cli.done.stderr), text(engine.stderr), `${args[0]}: the same errors`);
      }
    }
    assert.ok(seen.deferred >= 5 && seen.answered >= 5, JSON.stringify(seen));
  } finally {
    rmSync(top, { recursive: true, force: true });
  }
});

void test("a review-round the CLI follows with Python is deferred by the twin, which runs none", () => {
  const top = mkdtempSync(join(tmpdir(), "ao-twin-round-"));
  try {
    // The directory name cannot identify a repository, but the lineage bridge has an explicit one.
    const run = runner(top, { AO_DAEMON_STATE_STORE: join(top, "store") }, ASSETS, "wt-twin");
    const round = [
      "review-round",
      "--dirty",
      "--ref",
      "item-7",
      "--run-id",
      "pass-1",
      "--repo",
      "x",
    ];
    const twin = run(ENGINE_CALL, [JSON.stringify(round)]);
    assert.equal(twin.python, false, "the twin ran Python");
    assert.equal((JSON.parse(twin.done.stdout) as { deferred: boolean }).deferred, true);
    assert.equal(run(CLI, round).python, true, "the CLI follows it with Python");
  } finally {
    rmSync(top, { recursive: true, force: true });
  }
});
