// The host fixture the escalate differentials share: each case runs the engine and Python on the
// same box and compares the exit code, both streams and every file, or proves the defer wrote nothing.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test, { type TestContext } from "node:test";

import { pythonRegex } from "../parity/regex.ts";
import { dispatchSliceA } from "../slice-router/entry.ts";
import {
  buildHost,
  comparable,
  guardDefer,
  observe,
  tree,
  type Run,
} from "../slice-router/host-shape/tree.ts";

export type Edit = (config: string) => void;
export type Case = {
  name: string;
  edit?: Edit;
  flags?: Record<string, string | null>;
  /** `{box}` in a word is the folder that holds the home and the checkout. */
  append?: readonly string[];
  reason?: string;
  auto?: boolean;
  /** The exit code both engines give (0 unless set). */
  code?: number;
  /** The call answers without a switch, so neither engine may touch a file. */
  quiet?: true;
  /** Text the answer must hold, so that two engines failing alike cannot pass. */
  says?: string;
  /** The directory the call runs in, below the checkout. The edit creates it. */
  inside?: string;
};

export function replace(file: string, from: string, to: string): Edit {
  return (config) => {
    const path = join(config, file);
    const source = readFileSync(path, "utf8");
    assert.ok(source.includes(from), from);
    writeFileSync(path, source.replace(from, to));
  };
}

export const pref = (value: string): Edit =>
  replace("assets.yaml", "preferences:", "preferences:\n  " + value);
export const pool = (value: string): Edit =>
  replace("assets.yaml", "- id: codex", "- id: codex\n    " + value);
export const pause = (key: string): Edit =>
  replace("plans/harvest.md", '"item item-9"', JSON.stringify(key));

export function ledgerRow(fields: Record<string, unknown>): Edit {
  return (config) =>
    appendFileSync(
      join(config, "ledger.jsonl"),
      JSON.stringify({
        ts: "2026-12-01T10:14:00+00:00",
        repo: "orchard",
        ref: "item-7",
        ...fields,
      }) + "\n",
    );
}

export function argsOf(spec: Case): string[] {
  const flags: Record<string, string | null> = {
    "--role": "implementer",
    "--ref": "item-7",
    "--current": "codex:gpt-6-2-sol@medium",
    "--cause": "rework",
    "--complexity": "standard",
    "--risk": "low",
    "--available": "claude:claude-opus-5-5,codex:gpt-6-2-sol",
    "--run-id": "escalation-test",
    ...spec.flags,
  };
  return [
    ...Object.entries(flags).flatMap(([key, value]) => (value === null ? [] : [key, value])),
    ...(spec.append ?? []),
  ];
}

export const root = new URL("../../../", import.meta.url).pathname;
export const ledgerName = "home/.config/agent-orchestration/ledger.jsonl";

function normalized(run: Run, auto: boolean) {
  const done = comparable(run, true);
  // The runs start seconds apart, so a cooldown can lose its last minute between them.
  done.outcome.stdout = done.outcome.stdout.replaceAll(
    pythonRegex(String.raw`\(\d+m remaining\)`, "g"),
    "(<n>m remaining)",
  );
  if (auto) {
    const id = pythonRegex("dispatch-check --selection ([a-f0-9]{32}) --ref").exec(
      done.outcome.stdout,
    )?.[1];
    assert.ok(id !== undefined, done.outcome.stdout);
    assert.ok(done.files[ledgerName]?.includes(`"run_id":"${id}"`) === true);
    done.outcome.stdout = done.outcome.stdout.replace(id, "<run>");
    done.files[ledgerName] = done.files[ledgerName].replace(id, "<run>");
  }
  return done;
}

type Box = {
  box: string;
  cwd: string;
  path: string;
  files: () => ReturnType<typeof tree>;
  engine: (argv: string[]) => ReturnType<typeof dispatchSliceA>;
  oracle: (argv: string[]) => Run;
};

export function sandbox(t: TestContext, edit?: Edit, inside = ""): Box {
  const dir = mkdtempSync(join(process.env.TMPDIR ?? "/tmp", "escalate-host-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const box = join(dir, "box");
  writeFileSync(join(dir, "gh"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  const path = `${dir}:${process.env.PATH ?? ""}`;
  const home = join(box, "home");
  const cwd = join(box, "orchard");
  const now = new Date().toISOString();
  const env = {
    HOME: home,
    PATH: path,
    TZ: process.env.TZ,
    T3CODE_THREAD_ID: "t-1",
    AO_LEDGER_CACHE: "0",
    AO_LEDGER_INDEX: "0",
    _AO_HANDED_OFF: "1",
    PYTHONDONTWRITEBYTECODE: "1",
  };
  const reset = () => {
    buildHost(box, now, path);
    edit?.(join(home, ".config/agent-orchestration"));
  };
  reset();
  const engine = (argv: string[]) =>
    guardDefer(["escalate", ...argv], () =>
      dispatchSliceA("escalate", argv, {
        cwd: join(cwd, inside),
        route: {
          assets: { preferences: { runtime: { engine: "ts" } } },
          env,
          nativeAvailable: true,
          nodeAvailable: true,
        },
      }),
    );
  const oracle = (argv: string[]) => {
    reset();
    return observe(box, cwd, path, argv, () => {
      const result = spawnSync(
        "python3",
        [join(root, "skills/agent-orchestration/scripts/orch.py"), "escalate", ...argv],
        { cwd: join(cwd, inside), env, encoding: "utf8", timeout: 15_000 },
      );
      assert.ifError(result.error);
      return { code: result.status, stdout: result.stdout, stderr: result.stderr };
    });
  };
  return { box, cwd, path, files: () => tree(box), engine, oracle };
}

export function runCases(cases: readonly Case[]): void {
  for (const spec of cases)
    void test(spec.name, (t) => {
      const { box, cwd, path, files, engine, oracle } = sandbox(t, spec.edit, spec.inside);
      const argv = argsOf(spec).map((word) => word.replaceAll("{box}", box));
      const before = files();
      if (spec.reason === undefined) {
        const actual = observe(box, cwd, path, argv, () => {
          const result = engine(argv);
          assert.equal(result.status, "handled", JSON.stringify(result));
          return { code: result.exitCode, stdout: result.stdout, stderr: result.stderr };
        });
        assert.equal(actual.outcome.code, spec.code ?? 0, actual.outcome.stdout);
        assert.ok(actual.outcome.stdout.includes(spec.says ?? ""), actual.outcome.stdout);
        const quiet = spec.quiet === true || spec.append?.includes("--dry-run") === true;
        if (quiet) assert.deepEqual(files(), before);
        assert.deepEqual(
          normalized(actual, spec.auto ?? false),
          normalized(oracle(argv), spec.auto ?? false),
        );
      } else {
        const result = engine(argv);
        assert.equal(result.status, "defer");
        assert.ok(result.reason.includes(spec.reason), result.reason);
        assert.deepEqual(files(), before);
        assert.notEqual(oracle(argv).outcome.code, null);
      }
    });
}
