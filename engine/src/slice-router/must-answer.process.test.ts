import assert from "node:assert/strict";
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import test, { after } from "node:test";

import { runOrchPython } from "../../tooling/python-oracle-worker.ts";
import {
  SLICE_A_COMMANDS,
  SLICE_B_COMMANDS,
  SLICE_C_COMMANDS,
  dispatchSliceA,
  dispatchSliceB,
  dispatchSliceC,
  type SliceCResult,
} from "./entry.ts";
import { documentedForms, formWords } from "./host-shape/documented.ts";
import {
  buildHost,
  comparable,
  fixtureHostId,
  guardDefer,
  observe,
  refusal,
  tree,
  type Run,
} from "./host-shape/tree.ts";

// The definition of done for a host without the Python bridge (#618): every command form in
// `host-shape/must-answer.json` runs against a synthetic copy of a real host's shape (repo and
// provider aliases, a local catalog, a ledger with an archive and a gate index, plans, a git
// checkout, harness thread variables, non-ASCII letters). Each row to port says `handled`,
// `handled: refusal` (the engine only rejects the invocation) or `deferred: <guard>`, and every
// direction fails: a row whose behaviour changes must be flipped in the same change. A handled row
// must also equal Python in stdout, stderr, exit code and written files (the git index by what Git
// reads from it).
//
// Each row to port carries its soak `stage` (1-4, cutover design sections 3-4). A form that PR 5b
// drops and never ports is expected `retired`, with the owner decision in `retired` (1a: split
// ledger repair; 3d: `rebalance`, `schedule-codex`, `export-sessions`; 4: `correct-identity`): the
// engine must leave it to Python, and totals leave it out. Stages the design table does not name: `digest`, `severity` and `worktrees` reads are 2, `snapshot`,
// `decide --reject` and `worktrees --retire` are 3; a board or item form that writes is 3.
const here = new URL("./", import.meta.url).pathname;
const root = join(here, "../../../");
const oracle = process.env.ORCH_BIN ?? "";

type Form = {
  args: string[];
  expect: string;
  exitCode?: number;
  stage?: number;
  retired?: string;
  freshHost?: true;
  /** Stores only the engine keeps: each must be written, and Python writes none. */
  engineFiles?: string[];
  env?: Record<string, string>;
};
const ALLOWED_ROW_ENV = new Set(["AO_PRIVATE_TERMS"]);
const forms = JSON.parse(readFileSync(join(here, "host-shape/must-answer.json"), "utf8")) as Form[];

const base = mkdtempSync(join(tmpdir(), "must-answer-"));
after(() => rmSync(base, { recursive: true, force: true }));

// One fixed location, so both runs print and record the same absolute paths.
const box = join(base, "box");
const home = join(box, "home");
const work = join(box, "orchard");
const bin = join(base, "bin");
mkdirSync(bin);
// No form may reach a real forge.
writeFileSync(join(bin, "gh"), "#!/bin/sh\nexit 1\n");
chmodSync(join(bin, "gh"), 0o755);

const isAbsent = (path: string): boolean => {
  try {
    lstatSync(path);
    return false;
  } catch {
    return true;
  }
};
// `pnpm exec` prepends `engine/node_modules/.bin`, which contains `swarmready` and would trigger
// `plan close`'s intentional `an evidence store may be on PATH` deferral.
const cleanPath = (process.env.PATH ?? "")
  .split(":")
  .filter((dir) => dir !== "" && isAbsent(join(dir, "swarmready")))
  .join(":");

// The engine runs in this process and Python in a child: both must see exactly this environment, so
// the runner's own thread, settings and `TZ` variables are removed here, not only from the child's.
const env: Record<string, string> = {
  PATH: `${bin}:${cleanPath}`,
  HOME: home,
  XDG_STATE_HOME: join(home, ".local/state"),
  XDG_CONFIG_HOME: join(home, ".config"),
  LANG: "C.UTF-8",
  CLAUDECODE: "1",
  GIT_EDITOR: "true",
  CLAUDE_CODE_SESSION_ID: "00000000-0000-4000-8000-000000000001",
  T3CODE_THREAD_ID: "t-1",
};
for (const name of Object.keys(process.env)) delete process.env[name];
Object.assign(process.env, env);

// The retro claim must still be open, so its start is recent; a minute back, no run writes that
// second again, which would leave it unmasked on one side only.
const now = `${new Date(Date.now() - 60_000).toISOString().slice(0, 19)}+00:00`;

/** A fresh copy of the host, and the two commits of its checkout. */
function build(freshHost: boolean) {
  const shas = buildHost(box, now, env.PATH ?? "");
  if (freshHost) rmSync(join(box, fixtureHostId));
  return shas;
}

const within = (names: readonly string[], name: string): boolean => names.includes(name);

function resolveRowEnv(rowEnv: Record<string, string> | undefined): Record<string, string> {
  if (rowEnv === undefined) return env;
  const merged = { ...env };
  for (const [name, value] of Object.entries(rowEnv)) {
    assert.ok(ALLOWED_ROW_ENV.has(name), `row env variable is not allow-listed: ${name}`);
    merged[name] = value.replaceAll("{box}", box);
  }
  return merged;
}

function setProcessEnv(next: Record<string, string>): void {
  for (const name of Object.keys(process.env)) delete process.env[name];
  Object.assign(process.env, next);
}

function port(command: string, argv: string[], runEnv: Record<string, string>): SliceCResult {
  const route = {
    assets: { preferences: { runtime: { engine: "ts" } } },
    env: runEnv,
    nativeAvailable: true,
    nodeAvailable: true,
  };
  const dispatch = within(SLICE_A_COMMANDS, command)
    ? dispatchSliceA
    : within(SLICE_B_COMMANDS, command)
      ? dispatchSliceB
      : dispatchSliceC;
  // As in the CLI, the engine's process sits in the caller's directory.
  const before = process.cwd();
  process.chdir(work);
  try {
    return guardDefer([command, ...argv], () => dispatch(command, argv, { cwd: work, route }));
  } finally {
    process.chdir(before);
  }
}

function python(
  command: string,
  argv: string[],
  freshHost: boolean,
  runEnv: Record<string, string>,
): Run {
  build(freshHost);
  return observe(box, work, runEnv.PATH ?? "", [command, ...argv], () => {
    const done = runOrchPython([command, ...argv], {
      cwd: work,
      input: "",
      env: { ...runEnv, PYTHONDONTWRITEBYTECODE: "1", _AO_HANDED_OFF: "1" },
      timeoutMs: 60_000,
      isolated: false,
      oracle,
    });
    return { code: done.status, stdout: done.stdout, stderr: done.stderr };
  });
}

void test("the list covers every dispatcher command and every documented form", () => {
  const listed = new Set(forms.map((form) => form.args[0]));
  for (const command of [...SLICE_A_COMMANDS, ...SLICE_B_COMMANDS, ...SLICE_C_COMMANDS])
    assert.ok(listed.has(command), `add a form for ${command} to host-shape/must-answer.json`);
  // Each mention's flags, selector values and subcommand must meet in one row. Other values are
  // picked by hand; prose naming a flag without its command is not seen.
  const has = (command: string, words: string[]): boolean =>
    forms.some(
      ({ args }) => args[0] === command && words.every((word) => formWords(args).includes(word)),
    );
  // `worktrees` is engine only and never dispatched to a slice, so it has no row to compare.
  const missing = documentedForms(join(root, "skills/agent-orchestration"), listed).filter(
    ([command, ...words]) => command !== "worktrees" && !has(command, words),
  );
  assert.deepEqual(missing, [], "add these documented forms to host-shape/must-answer.json");
  // A receipt changes what `select` reads and writes for every role, though no one mention says so.
  for (const role of ["implementer", "reviewer", "orchestrator"]) {
    assert.ok(has("select", [`--role ${role}`, "--run-id"]), `add a ${role} receipt form`);
    assert.ok(
      forms.some(
        ({ args }) =>
          args[0] === "select" &&
          formWords(args).includes(`--role ${role}`) &&
          !args.includes("--run-id"),
      ),
      `add a ${role} form without a receipt`,
    );
  }
  const rows = forms.map((form) => JSON.stringify(form.args));
  assert.equal(new Set(rows).size, rows.length, "a form is listed twice");
  for (const { args, expect, stage, retired } of forms)
    assert.ok(
      retired === undefined
        ? expect !== "retired" && [1, 2, 3, 4].includes(stage ?? 0)
        : expect === "retired" && stage === undefined,
      `give ${args.join(" ")} a stage of 1-4, or expect retired with only the retiring decision`,
    );
});

for (const form of forms) {
  const { args, expect, exitCode, stage, freshHost = false, engineFiles = [], env: rowEnv } = form;
  void test(args.join(" "), () => {
    const runEnv = resolveRowEnv(rowEnv);
    if (rowEnv !== undefined) setProcessEnv(runEnv);
    try {
      const shas = build(freshHost);
      const [command = "", ...argv] = args.map((arg) =>
        arg
          .replaceAll("{base}", shas.base)
          .replaceAll("{head}", shas.head)
          .replaceAll("{box}", box),
      );
      const initial = tree(box);
      let result: SliceCResult | undefined;
      const engine = observe(box, work, runEnv.PATH ?? "", [command, ...argv], () => {
        result = port(command, argv, runEnv);
        const done = result.status === "defer" ? undefined : result;
        return {
          code: done?.exitCode ?? null,
          stdout: done?.stdout ?? "",
          stderr: done?.stderr ?? "",
        };
      });
      assert.ok(result);
      if (stage === 1) assert.deepEqual(tree(box), initial, "a stage 1 form must write nothing");
      if (result.status === "defer") {
        const why = result.reason.replaceAll(box, "<box>");
        assert.ok(
          expect === "retired" ||
            (expect.startsWith("deferred: ") && why.includes(expect.slice("deferred: ".length))),
          `the row says "${expect}" but the engine deferred: ${why}`,
        );
        // Byte for byte, the index too: a deferred form may not even refresh it.
        assert.deepEqual(tree(box), initial, "a deferred form must leave the host unchanged");
        return;
      }
      if (exitCode !== undefined) assert.equal(result.exitCode, exitCode);
      const actual = refusal(engine.outcome) ? "handled: refusal" : "handled";
      assert.equal(expect, actual, "the engine's answer changed kind; flip its row");
      const actualRun = comparable(engine, true);
      const expectedRun = comparable(python(command, argv, freshHost, runEnv), true);
      if (
        command === "history" &&
        argv.includes("--models") &&
        argv.includes("--json") &&
        !argv.includes("--now")
      ) {
        assert.equal(actualRun.outcome.code, expectedRun.outcome.code);
        assert.equal(actualRun.outcome.stderr, expectedRun.outcome.stderr);
        assert.deepEqual(actualRun.files, expectedRun.files);
        const got = JSON.parse(actualRun.outcome.stdout) as {
          strata: Array<Record<string, unknown>>;
        } & Record<string, unknown>;
        const want = JSON.parse(expectedRun.outcome.stdout) as {
          strata: Array<Record<string, unknown>>;
        } & Record<string, unknown>;
        assert.equal(got.strata.length, want.strata.length);
        for (const [index, row] of got.strata.entries()) {
          const ref = want.strata[index];
          assert.ok(ref !== undefined);
          assert.equal(typeof row.n_eff, "number");
          assert.equal(typeof ref.n_eff, "number");
          assert.ok(
            Math.abs((row.n_eff as number) - (ref.n_eff as number)) <= 1e-4,
            `n_eff drift ${String(row.n_eff)} vs ${String(ref.n_eff)}`,
          );
          row.n_eff = ref.n_eff;
        }
        assert.deepEqual(got, want);
        return;
      }
      for (const name of engineFiles) {
        assert.ok(name in actualRun.files && !(name in expectedRun.files), `engine-only ${name}`);
        delete actualRun.files[name];
      }
      assert.deepEqual(actualRun, expectedRun);
    } finally {
      if (rowEnv !== undefined) setProcessEnv(env);
    }
  });
}

void test("an unbound dispatch mismatch defers before any write", () => {
  build(false);
  const argv = [
    "--ref",
    "item-7",
    "--expected",
    "claude:claude-opus-5-5@high",
    "--provider",
    "claude",
    "--model",
    "claude-opus-5-5",
    "--effort",
    "low",
  ];
  const initial = tree(box);
  assert.equal(port("dispatch-check", argv, env).status, "defer");
  assert.deepEqual(tree(box), initial);
});

void test("dispatch-check evaluates paused numeric ref #12 natively matching Python", () => {
  const fixedNow = "2026-12-01T10:15:00+00:00";
  const argv = [
    "--ref",
    "#12",
    "--selection",
    "sel-fixture-1",
    "--provider",
    "claude",
    "--model",
    "claude-opus-5-5",
    "--effort",
    "high",
    "--service-tier",
    "default",
    "--worker-run",
    "run-1",
    "--now",
    fixedNow,
  ];
  const cases = [
    {
      pause: '{"ref #12": "waiting"}',
      expectedHold: "action: hold ref harvest/#12 until the owner resumes it\n",
    },
    {
      pause: '{"ref maintainers/orchard#12": "waiting"}',
      expectedHold: "action: hold ref harvest/maintainers/orchard#12 until the owner resumes it\n",
    },
  ];
  for (const { pause, expectedHold } of cases) {
    const planPath = join(home, ".config/agent-orchestration/plans/harvest.md");
    const setup = (): void => {
      build(false);
      writeFileSync(
        planPath,
        readFileSync(planPath, "utf8").replace('{"item item-9": "waiting"}', pause),
      );
    };
    setup();
    let result: SliceCResult | undefined;
    const engine = observe(box, work, env.PATH ?? "", ["dispatch-check", ...argv], () => {
      result = port("dispatch-check", argv, env);
      const done = result.status === "defer" ? undefined : result;
      return {
        code: done?.exitCode ?? null,
        stdout: done?.stdout ?? "",
        stderr: done?.stderr ?? "",
      };
    });
    assert.ok(result);
    assert.equal(result.status, "handled");
    assert.equal(result.exitCode, 0);
    assert.equal(result.stdout, expectedHold);
    assert.ok(result.stdout.includes("#12"));
    assert.ok(result.stdout.startsWith("action: hold "));
    const actualRun = comparable(engine, true);
    setup();
    const expectedRun = comparable(
      observe(box, work, env.PATH ?? "", ["dispatch-check", ...argv], () => {
        const done = runOrchPython(["dispatch-check", ...argv], {
          cwd: work,
          input: "",
          env: { ...env, PYTHONDONTWRITEBYTECODE: "1", _AO_HANDED_OFF: "1" },
          timeoutMs: 60_000,
          isolated: false,
          oracle,
        });
        return { code: done.status, stdout: done.stdout, stderr: done.stderr };
      }),
      true,
    );
    assert.deepEqual(actualRun, expectedRun);
  }
});

void test("a checkout change is visible even with a saved fixture index", () => {
  build(false);
  const path = env.PATH ?? "";
  const idle = () => ({ code: 0, stdout: "", stderr: "" });
  const seed = observe(box, work, path, [], idle);
  assert.deepEqual(observe(box, work, path, [], idle, seed).files, seed.files);

  writeFileSync(join(work, "untracked-fixture.txt"), "fixture\n");
  const live = observe(box, work, path, [], idle);
  assert.notEqual(live.files["orchard/.git/index"], seed.files["orchard/.git/index"]);
  assert.deepEqual(observe(box, work, path, [], idle, seed).files, live.files);
});

void test("totals by soak stage", (t) => {
  const toPort = forms.filter((row) => row.retired === undefined);
  const count = (label: string, rows: Form[]): void => {
    const answers = rows.filter((row) => row.expect === "handled").length;
    const refusals = rows.filter((row) => row.expect === "handled: refusal").length;
    const deferred = rows.length - answers - refusals;
    t.diagnostic(`${label}: ${answers} answers / ${refusals} refusals / ${deferred} deferred`);
  };
  for (const stage of [1, 2, 3, 4])
    count(
      `stage ${stage}`,
      toPort.filter((row) => row.stage === stage),
    );
  count("to port", toPort);
  t.diagnostic(`retired: ${forms.length - toPort.length}`);
});
