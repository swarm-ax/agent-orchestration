// The single snapshot tick (`tick-single.ts`) against `orch.py` on the must-answer synthetic host:
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  appendFileSync,
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { after, type TestContext } from "node:test";

// the answered shapes byte for byte, every other shape deferred before any lock or write.
import { PROCESS_HANG_TIMEOUT_MS } from "../../../tooling/process-timeout.fixture.ts";
import {
  buildHost,
  comparable,
  guardDefer,
  observe,
  tree,
  type Run,
} from "../../slice-router/host-shape/tree.ts";
import { guarded } from "../selection/types.ts";
import { runTickCommand } from "./tick.ts";

const orch = new URL("../../../../skills/agent-orchestration/scripts/orch.py", import.meta.url)
  .pathname;
const base = mkdtempSync(join(tmpdir(), "tick-single-"));
after(() => rmSync(base, { recursive: true, force: true }));

const box = join(base, "box");
const home = join(box, "home");
const work = join(box, "orchard");
const bin = join(base, "bin");
mkdirSync(bin);
writeFileSync(join(bin, "gh"), "#!/bin/sh\nexit 1\n");
chmodSync(join(bin, "gh"), 0o755);

const env: Record<string, string> = {
  PATH: `${bin}:${process.env.PATH ?? ""}`,
  HOME: home,
  XDG_STATE_HOME: join(home, ".local/state"),
  XDG_CONFIG_HOME: join(home, ".config"),
  LANG: "C.UTF-8",
  CLAUDECODE: "1",
  CLAUDE_CODE_SESSION_ID: "00000000-0000-4000-8000-000000000001",
  T3CODE_THREAD_ID: "t-1",
};
for (const name of Object.keys(process.env)) delete process.env[name];
Object.assign(process.env, env);

const config = join(home, ".config/agent-orchestration");
const assets = join(config, "assets.yaml");
const snapshot = join(work, "harvest.threads.json");
const plan = join(work, "harvest.md");
const state = join(work, "harvest.tick.json");

const now = `${new Date(Date.now() - 60_000).toISOString().slice(0, 19)}+00:00`;
const build = (change: () => void): void => {
  buildHost(box, now, env.PATH ?? "");
  change();
};

const engine = (args: string[]): Run =>
  observe(box, work, env.PATH ?? "", ["tick", ...args], () => {
    const result = guardDefer(["tick", ...args], () =>
      guarded(() => runTickCommand(args, { cwd: work, home, assetsPath: assets, env })),
    );
    if (result.kind === "defer")
      return { code: null, stdout: "", stderr: `deferred: ${result.reason}` };
    return { code: result.exitCode, stdout: result.stdout, stderr: result.stderr };
  });

const python = (args: string[]): Run =>
  observe(box, work, env.PATH ?? "", ["tick", ...args], () => {
    const done = spawnSync("python3", [orch, "tick", ...args], {
      cwd: work,
      encoding: "utf8",
      timeout: PROCESS_HANG_TIMEOUT_MS,
      env: { ...env, PYTHONDONTWRITEBYTECODE: "1", _AO_HANDED_OFF: "1" },
    });
    return { code: done.status, stdout: done.stdout, stderr: done.stderr };
  });

const edit = (path: string, from: string, to: string): void => {
  const text = readFileSync(path, "utf8");
  assert.ok(text.includes(from), `${path} lacks ${from}`);
  writeFileSync(path, text.replace(from, to));
};
const threads = (rows: string): string =>
  `{"repo": "orchard", "owner_thread": "t-1", "threads": [${rows}]}\n`;
const owner = `{"id": "t-1", "ref": "item-7", "state": "running", "role": "orchestrator"}`;
const unpaused = (): void => edit(plan, '<!-- orch:paused {"item item-9": "waiting"} -->', "");
const sibling = (name: string, owned: string, status: string, linked: string): void =>
  writeFileSync(
    join(work, name),
    `# ${name}\n\n## Current state\n\n- Owner thread: ${owned}\n\n### Items\n\n` +
      "| ID  | Item  | State | Needs owner | Threads |\n| --- | ----- | ----- | ----------- | ------- |\n" +
      `| c-1 | Injerto | ${status} | no | ${linked} |\n`,
  );
// A plan of the same coordinator links `t-9`, the owner of another plan.
const delegating = (status: string): void => {
  sibling("coordination.md", "t-1", status, "t-9");
  sibling("graft.md", "t-9", "pendiente", "");
};

const answered: ReadonlyArray<readonly [string, () => void]> = [
  ["the fixture", () => {}],
  ["snapshot metadata", () => edit(snapshot, '"repo":', '"metadata": {"source": "test"}, "repo":')],
  [
    "an unrelated implementer review",
    () =>
      appendFileSync(
        ledger,
        `{"event":"review-round","repo":"elsewhere","ref":"item-7","implementer":"model","finding_classes":{"correctness":1}}\n`,
      ),
  ],
  [
    "an implementer review without finding classes",
    () =>
      appendFileSync(
        ledger,
        `{"event":"review-round","repo":"orchard","ref":"item-7","result":"findings","implementer":"model"}\n`,
      ),
  ],
  ["a plan with no hold", unpaused],
  [
    "a ready item with dotted ID",
    () => {
      unpaused();
      edit(plan, "item-7", "item.7");
    },
  ],
  [
    "a waiting worker",
    () =>
      writeFileSync(
        snapshot,
        threads(
          `${owner}, {"id": "w-1", "ref": "item-7", "state": "waiting", "role": "implementer"}`,
        ),
      ),
  ],
  [
    "no ready item",
    () => {
      unpaused();
      edit(plan, "| Podar el cerezo     | pendiente |", "| Podar el cerezo     | hecho     |");
      edit(plan, "| Regar el huerto     | pendiente |", "| Regar el huerto     | blocked   |");
    },
  ],
  ["a coordinator plan whose only link is done", () => delegating("hecho")],
  [
    "a thread on the held item",
    () => writeFileSync(snapshot, threads(owner.replace("item-7", "item-9"))),
  ],
  ["a paused plan", () => edit(plan, '"item item-9"', '"plan"')],
  ["a stale plan", () => utimesSync(plan, 1_700_000_000, 1_700_000_000)],
  [
    "an unlisted thread ref",
    () => writeFileSync(snapshot, threads(owner.replace("item-7", "item-999"))),
  ],
  [
    "a hold on an item absent from the table",
    () => {
      edit(plan, '"item item-9"', '"item item-999"');
      writeFileSync(snapshot, threads(owner.replace("item-7", "item-999")));
    },
  ],
  ["empty dispatch receipts", () => writeFileSync(join(work, "harvest.md.dispatch.json"), "{}\n")],
  [
    "a pending dispatch receipt reserving the ready item",
    () =>
      writeFileSync(
        join(work, "harvest.md.dispatch.json"),
        JSON.stringify({
          "launch-0123456789abcdef0123456789abcdef": {
            item: "item-7",
            step: "step-1",
            state: "pendiente",
          },
        }) + "\n",
      ),
  ],
  [
    "a finished managed plan",
    () => {
      unpaused();
      edit(plan, "| Podar el cerezo     | pendiente |", "| Podar el cerezo     | hecho     |");
      edit(plan, "| Regar el huerto     | pendiente |", "| Regar el huerto     | hecho     |");
    },
  ],
  [
    "a closed managed plan",
    () =>
      edit(
        plan,
        '<!-- orch:paused {"item item-9": "waiting"} -->',
        "<!-- orch:closed 2026-12-01T00:00:00+00:00 -->",
      ),
  ],
  ["a child plan", () => writeFileSync(join(work, "child.md"), "- Reports to: t-1\n")],
  ["a child plan linked by an open row", () => delegating("pendiente")],
  [
    "a review that found something",
    () =>
      appendFileSync(
        ledger,
        `{"ts":"${now}","event":"review-round","repo":"orchard","ref":"item-7","result":"findings"}\n`,
      ),
  ],
  [
    "review rounds exceeding cap",
    () =>
      appendFileSync(
        ledger,
        Array.from(
          { length: 6 },
          () =>
            `{"ts":"${now}","event":"review-round","repo":"orchard","ref":"item-7","result":"findings"}\n`,
        ).join(""),
      ),
  ],
  [
    "a recorded review-cap decision",
    () =>
      appendFileSync(
        ledger,
        `{"ts":"${now}","event":"review-round","repo":"orchard","ref":"item-7","result":"findings"}\n` +
          `{"ts":"${now}","event":"review-cap","repo":"orchard","ref":"item-7","decision":"close-and-redesign"}\n`,
      ),
  ],
  [
    "R1: a design-gap round with a run_id emits redesign advisory",
    () =>
      appendFileSync(
        ledger,
        `{"ts":"${now}","event":"review-round","repo":"orchard","ref":"item-7","run_id":"rev-1","result":"design-gap"}\n`,
      ),
  ],
  [
    "R1: a recorded redesign friction row suppresses redesign advisory",
    () =>
      appendFileSync(
        ledger,
        `{"ts":"${now}","event":"review-round","repo":"orchard","ref":"item-7","run_id":"rev-1","result":"design-gap"}\n` +
          `{"ts":"${now}","event":"friction","repo":"orchard","ref":"item-7","run_id":"rev-1","note":"redesign: #42"}\n`,
      ),
  ],
  [
    "R2: more than 10 overrun refs cap advisories and crossings",
    () =>
      appendFileSync(
        ledger,
        Array.from({ length: 12 }, (_, i) =>
          Array.from(
            { length: 6 },
            () =>
              `{"ts":"${now}","event":"review-round","repo":"orchard","ref":"item-${10 + i}","result":"findings"}\n`,
          ).join(""),
        ).join(""),
      ),
  ],
  [
    "R3: unresolved design-gap in same base/head range still triggers redesign",
    () => {
      const b = "1".repeat(40);
      const h = "2".repeat(40);
      appendFileSync(
        ledger,
        `{"ts":"${now}","event":"review-round","repo":"orchard","ref":"item-7","run_id":"rev-1","result":"design-gap","base":"${b}","head":"${h}","dirty":false}\n` +
          `{"ts":"${now}","event":"review-round","repo":"orchard","ref":"item-7","run_id":"rev-2","result":"clean","base":"${b}","head":"${h}","dirty":false}\n`,
      );
    },
  ],
  [
    "R4: thread condition precedes overrun and round refs precede cap-only refs",
    () =>
      appendFileSync(
        ledger,
        `{"ts":"${now}","event":"review-cap","repo":"orchard","ref":"item-9","decision":"close-and-redesign"}\n` +
          Array.from(
            { length: 6 },
            () =>
              `{"ts":"${now}","event":"review-round","repo":"orchard","ref":"item-8","result":"findings"}\n`,
          ).join("") +
          `{"ts":"${now}","event":"review-round","repo":"orchard","ref":"item-7","run_id":"rev-1","result":"design-gap"}\n`,
      ),
  ],
];

for (const [name, change] of answered)
  for (const args of [["harvest.threads.json"], ["--managed", "harvest.threads.json"]])
    void test(`answers ${name}: tick ${args.join(" ")}`, () => {
      build(change);
      const mine = engine(args);
      assert.equal(mine.outcome.code, 0, mine.outcome.stderr);
      build(change);
      assert.deepEqual(comparable(mine, true), comparable(python(args), true));
    });

const ledger = join(config, "ledger.jsonl");
const deferred: ReadonlyArray<readonly [string, string[], () => void]> = [
  ["an earlier tick state", [], () => writeFileSync(state, "{}\n")],
  ["an extra flag", ["--full"], () => {}],
  [
    "a thread with progress evidence",
    [],
    () => writeFileSync(snapshot, threads(owner.replace("}", `, "progress_at": "${now}"}`))),
  ],
  ["a quota thread", [], () => writeFileSync(snapshot, threads(owner.replace("running", "quota")))],
  ["tick preferences", [], () => edit(assets, "preferences:\n", "preferences:\n  tick: {}\n")],
  ["a malformed snapshot", [], () => writeFileSync(snapshot, "{")],
];

for (const [name, flags, change] of deferred)
  void test(`defers ${name} without writing`, () => {
    build(change);
    const before = tree(box);
    const run = engine([...flags, "harvest.threads.json"]);
    assert.equal(run.outcome.code, null, run.outcome.stdout);
    assert.deepEqual(tree(box), before);
  });

void test("orch.py reports the child plan that an open row links", () => {
  build(() => delegating("pendiente"));
  const { stdout } = python(["harvest.threads.json"]).outcome;
  assert.ok(stdout.includes("child health: t-9 | plan graft "), stdout);
});

void test("falls back to the unique open orchestrator thread for child health", () => {
  const setup = () => {
    edit(plan, "- Owner thread: t-1\n", "");
    writeFileSync(snapshot, `{"repo": "orchard", "threads": [${owner}]}\n`);
    delegating("pendiente");
  };
  build(setup);
  const mine = engine(["harvest.threads.json"]);
  assert.equal(mine.outcome.code, 0, mine.outcome.stderr);
  assert.ok(mine.outcome.stdout.includes("child health: t-9 | plan graft "), mine.outcome.stdout);
  build(setup);
  assert.deepEqual(comparable(mine, true), comparable(python(["harvest.threads.json"]), true));
});

for (const [label, root, stem, over] of [
  ["short", existsSync("/tmp") ? "/tmp" : tmpdir(), "h", false],
  ["long", base, "h".repeat(120), true],
] as const)
  void test(`stale managed tick keeps ${over ? "long" : "short"} actions matching orch.py (${label} path)`, () => {
    const dir = mkdtempSync(join(root, "ts-"));
    try {
      const snapName = `${stem}.threads.json`;
      const planPath = join(dir, `${stem}.md`);
      const snapPath = join(dir, snapName);
      const runIn = (fn: () => Run["outcome"]): Run["outcome"] => {
        build(() => {});
        mkdirSync(dir, { recursive: true });
        rmSync(join(dir, `${stem}.tick.json`), { force: true });
        rmSync(join(dir, `${stem}.tick.json.lock.sqlite`), { force: true });
        copyFileSync(plan, planPath);
        copyFileSync(snapshot, snapPath);
        utimesSync(planPath, 1_700_000_000, 1_700_000_000);
        return fn();
      };
      const mine = runIn(() => {
        const result = guardDefer(["tick", "--managed", snapName], () =>
          guarded(() =>
            runTickCommand(["--managed", snapName], { cwd: dir, home, assetsPath: assets, env }),
          ),
        );
        if (result.kind === "defer")
          return { code: null, stdout: "", stderr: `deferred: ${result.reason}` };
        return { code: result.exitCode, stdout: result.stdout, stderr: result.stderr };
      });
      const oracle = runIn(() => {
        const done = spawnSync("python3", [orch, "tick", "--managed", snapName], {
          cwd: dir,
          encoding: "utf8",
          timeout: PROCESS_HANG_TIMEOUT_MS,
          env: { ...env, PYTHONDONTWRITEBYTECODE: "1", _AO_HANDED_OFF: "1" },
        });
        return { code: done.status, stdout: done.stdout, stderr: done.stderr };
      });
      assert.equal(mine.code, 0, mine.stderr);
      assert.deepEqual(mine, oracle);
      const folded = mine.stdout.includes("follow the listed actions in order");
      assert.equal(folded, over, mine.stdout);
      if (over) {
        const lines = mine.stdout.split("\n");
        const firstCrossing = lines.findIndex((line) => line.startsWith("crossing: "));
        assert.ok(
          lines[firstCrossing]?.startsWith("crossing: wake orchestrator") ?? false,
          lines[firstCrossing],
        );
        assert.ok(
          lines[firstCrossing + 1]?.startsWith("crossing: run orch.py item ready ") ?? false,
          lines[firstCrossing + 1],
        );
        assert.equal(lines[firstCrossing + 2], "crossing: plan Items need a refresh");
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

for (const repo of [
  "wt-orchard",
  "WT",
  "t3-0a1b2c",
  "orchard-0a1b2c3d",
  ".orchard",
  "maintainers/orchard",
  "unknown",
])
  void test(`defers the invalid repo ${repo} without writing`, () => {
    const change = (): void => edit(snapshot, '"repo": "orchard"', `"repo": "${repo}"`);
    build(change);
    const before = tree(box);
    const run = engine(["harvest.threads.json"]);
    assert.equal(run.outcome.code, null, run.outcome.stdout);
    assert.deepEqual(tree(box), before);
    const oracle = python(["harvest.threads.json"]).outcome;
    assert.equal(oracle.code, 1);
    assert.ok(oracle.stdout.includes("repair invalid thread snapshot"), oracle.stdout);
  });

type Writes = ReadonlyArray<readonly [string, string]>;

const exec = Object.getOwnPropertyDescriptor(DatabaseSync.prototype, "exec")
  ?.value as DatabaseSync["exec"];

/**
 * Runs `act` while this process holds the tick's lock. `writes` happen, and the lock is freed, only
 * once a `BEGIN IMMEDIATE` of the engine has met it busy: so after every read before the lock and
 * before any under it, however slow the host.
 */
function holding<T>(t: TestContext, writes: Writes, act: () => T): T {
  const lock = state + ".lock.sqlite";
  writeFileSync(lock, "", { mode: 0o600 });
  const holder = new DatabaseSync(lock);
  holder.exec("BEGIN IMMEDIATE");
  let waiting = false;
  const hook = t.mock.method(
    DatabaseSync.prototype,
    "exec",
    function (this: DatabaseSync, statement: string) {
      try {
        exec.call(this, statement);
      } catch (error) {
        // `errcode` 5 is SQLITE_BUSY.
        const { errcode } = error as { errcode?: number };
        if (!waiting && statement === "BEGIN IMMEDIATE" && errcode === 5) {
          waiting = true;
          for (const [path, text] of writes) writeFileSync(path, text, { mode: 0o600 });
          holder.exec("COMMIT");
        }
        throw error;
      }
    },
  );
  try {
    const result = act();
    assert.ok(waiting, "the engine never waited for the held lock");
    return result;
  } finally {
    hook.mock.restore();
    holder.close();
  }
}

// The lock file's bytes record who created it, and the ledger summary cache is kept only for a
// ledger old enough when read; every other file must match.
const unlocked = (run: Run): ReturnType<typeof comparable> => {
  const { outcome, files } = comparable(run, true);
  const kept = Object.entries(files).filter(
    ([name]) => !name.endsWith(".lock.sqlite") && !name.startsWith("home/.cache"),
  );
  return { outcome, files: Object.fromEntries(kept) };
};

/**
 * What changed during the lock wait must end as `orch.py` on the changed host ends: answered so by
 * the engine, or deferred with the state as the other writer left it and then run by `orch.py`.
 */
function race(t: TestContext, args: string[], writes: () => Writes): { run: Run; native: boolean } {
  build(() => {});
  const planned = writes();
  for (const [path, text] of planned) writeFileSync(path, text, { mode: 0o600 });
  const reference = python(args);

  build(() => {});
  let native = false;
  const run = observe(box, work, env.PATH ?? "", ["tick", ...args], () => {
    const mine = holding(t, planned, () => engine(args).outcome);
    native = mine.code !== null;
    if (native) return mine;
    const left = planned.find(([path]) => path === state)?.[1];
    assert.equal(existsSync(state) ? readFileSync(state, "utf8") : undefined, left);
    return python(args).outcome;
  });
  assert.deepEqual(unlocked(run), unlocked(reference));
  return { run, native };
}

const worker = `{"id": "w-1", "ref": "item-7", "state": "running", "role": "implementer"}`;
const found = Array.from(
  { length: 6 },
  () =>
    `{"ts":"${now}","event":"review-round","repo":"orchard","ref":"item-7","result":"findings"}\n`,
).join("");
const text = (path: string): string => readFileSync(path, "utf8");
const stateOf = (ts: string, members: string): string =>
  `{"ts": "${ts}", "members": ${members}, "quiet": 1, "active": []}\n`;
// Older than the run, so `comparable` compares it as written.
const secondsAgo = (age: number): string =>
  `${new Date(Date.now() - age * 1000).toISOString().slice(0, 19)}+00:00`;

// [name, what the holder writes, answered natively, a line `orch.py` must print]
const races: ReadonlyArray<readonly [string, () => Writes, boolean, string]> = [
  [
    "the snapshot changes",
    () => [[snapshot, threads(`${owner}, ${worker}`)]],
    true,
    "action: hold item",
  ],
  [
    "the plan is paused",
    () => [[plan, text(plan).replace('"item item-9"', '"plan"')]],
    true,
    "action: hold plan",
  ],
  [
    "review rounds are recorded",
    () => [[ledger, text(ledger) + found]],
    true,
    "review rounds exceed cap",
  ],
  [
    "another tick leaves different members",
    () => [[state, stateOf(now, '[["t-9", "item-7"]]')]],
    false,
    "action: ",
  ],
  [
    "another tick leaves an older timestamp",
    () => [[state, stateOf(secondsAgo(3600), '[["t-1", "item-7"]]')]],
    false,
    "action: ",
  ],
  [
    "another tick of the same members finishes",
    () => [[state, stateOf(secondsAgo(10), '[["t-1", "item-7"]]')]],
    false,
    "action: hold item",
  ],
];

for (const [name, writes, native, line] of races)
  for (const args of [["harvest.threads.json"], ["--managed", "harvest.threads.json"]])
    void test(`while waiting for the lock ${name}: tick ${args.join(" ")}`, (t) => {
      const result = race(t, args, writes);
      assert.equal(result.run.outcome.code, 0, result.run.outcome.stderr);
      const { stdout } = result.run.outcome;
      assert.ok(stdout.includes(line), stdout);
      assert.equal(result.native, native);
    });

void test("a stale single plan records the date in its nudge zone", () => {
  const configure = () => {
    unpaused();
    utimesSync(plan, 1_700_000_000, 1_700_000_000);
    writeFileSync(assets, "preferences: {board: {nudge_timezone: America/Los_Angeles}}\n");
  };
  const args = ["harvest.threads.json", "--now", "2026-03-04T05:06:07Z"];
  build(configure);
  const native = engine(args);
  assert.equal(native.outcome.code, 0, native.outcome.stderr);
  assert.ok(readFileSync(state, "utf8").includes('"stale_hint_day": "2026-03-03"'));
  build(configure);
  const oracle = python(args);
  assert.deepEqual(native.outcome, oracle.outcome);
  assert.ok(readFileSync(state, "utf8").includes('"stale_hint_day": "2026-03-03"'));
});

void test("single tick prints the approved global tier notice before child health and crossings", () => {
  const configure = () => {
    unpaused();
    delegating("pendiente");
    utimesSync(plan, 1_700_000_000, 1_700_000_000);
    writeFileSync(assets, "preferences: {approved_fast: [codex]}\n");
    mkdirSync(join(home, ".codex"), { recursive: true });
    writeFileSync(join(home, ".codex", "config.toml"), 'service_tier = "fast"\n');
  };
  const args = ["harvest.threads.json", "--now", "2026-03-04T05:06:07Z"];
  build(configure);
  const native = engine(args).outcome;
  build(configure);
  const oracle = python(args).outcome;
  assert.equal(oracle.code, 0, oracle.stderr);
  const notice = oracle.stdout.indexOf("sets fast globally");
  const health = oracle.stdout.indexOf("child health:");
  const crossing = oracle.stdout.indexOf("crossing:");
  assert.ok(notice >= 0 && notice < health && health < crossing, oracle.stdout);
  assert.deepEqual(native, oracle);
});

const withoutPlan: ReadonlyArray<readonly [string, string[], () => void]> = [
  ["a snapshot without a plan", ["harvest.threads.json"], () => rmSync(plan)],
  [
    "a snapshot without a plan or owner_thread and a #ref",
    ["harvest.threads.json"],
    () => {
      rmSync(plan);
      writeFileSync(
        snapshot,
        `{"repo": "orchard", "threads": [{"id": "w-1", "ref": "#42", "state": "running", "role": "implementer"}]}\n`,
      );
    },
  ],
  [
    "an empty snapshot without a plan",
    ["harvest.threads.json"],
    () => {
      rmSync(plan);
      writeFileSync(snapshot, `{"repo": "orchard", "threads": []}\n`);
    },
  ],
  [
    "a snapshot without a plan beside a sibling child plan",
    ["harvest.threads.json"],
    () => {
      rmSync(plan);
      delegating("pendiente");
    },
  ],
  [
    "a snapshot without a plan or assets file",
    ["harvest.threads.json"],
    () => {
      rmSync(plan);
      rmSync(assets);
    },
  ],
  [
    "a snapshot with a plan and no assets file",
    ["harvest.threads.json"],
    () => {
      rmSync(assets);
    },
  ],
  [
    "a snapshot without a plan under --managed",
    ["--managed", "harvest.threads.json"],
    () => rmSync(plan),
  ],
];

for (const [name, args, change] of withoutPlan)
  void test(`answers ${name}: tick ${args.join(" ")}`, () => {
    build(change);
    const mine = engine(args);
    assert.notEqual(mine.outcome.code, null, mine.outcome.stderr);
    build(change);
    const oracle = python(args);
    assert.deepEqual(unlocked(mine), unlocked(oracle));
  });

void test("defers a snapshot without a plan, assets, or ledger without writing", () => {
  build(() => {
    rmSync(plan);
    rmSync(assets);
    rmSync(ledger);
  });
  const before = tree(box);
  const run = engine(["harvest.threads.json"]);
  assert.equal(run.outcome.code, null, run.outcome.stdout);
  assert.deepEqual(tree(box), before);
});

void test("single tick emits implementer escalation advisory matching Python", () => {
  const configure = (rows: string, prefs = "") => {
    unpaused();
    writeFileSync(assets, prefs);
    writeFileSync(ledger, rows);
  };
  const baseRows = [
    JSON.stringify({
      ts: now,
      event: "select",
      role: "implementer",
      repo: "orchard",
      ref: "item-7",
      provider: "codex",
      model: "gpt-5",
      effort: "medium",
      effective: "codex:gpt-5@medium",
      complexity: "moderate",
      risk: "normal",
    }),
    JSON.stringify({
      ts: now,
      event: "review-round",
      repo: "orchard",
      ref: "item-7",
      run_id: "rev-1",
      base: "aaa",
      head: "bbb",
      result: "findings",
      implementer: "gpt-5",
      finding_classes: { "regression-vs-base": 2, nit: 4 },
    }),
    JSON.stringify({
      ts: now,
      event: "review-round",
      repo: "orchard",
      ref: "item-7",
      run_id: "rev-2",
      base: "aaa",
      head: "ccc",
      result: "findings",
      implementer: "gpt-5",
      finding_classes: { security: 1 },
    }),
  ];
  const args = ["harvest.threads.json", "--now", now];
  build(() => configure(baseRows.join("\n") + "\n"));
  const native = engine(args);
  build(() => configure(baseRows.join("\n") + "\n"));
  const oracle = python(args);
  assert.equal(oracle.outcome.code, 0, oracle.outcome.stderr);
  assert.ok(
    oracle.outcome.stdout.includes("advisory: rev-2 for item-7; run:"),
    oracle.outcome.stdout,
  );
  assert.ok(oracle.outcome.stdout.includes("--current codex:gpt-5@medium"), oracle.outcome.stdout);
  assert.ok(oracle.outcome.stdout.includes("--findings 3"), oracle.outcome.stdout);
  assert.deepEqual(native.outcome, oracle.outcome);

  // Without a prior select row, placeholder hints are emitted verbatim.
  const noSelect = baseRows.slice(1).join("\n") + "\n";
  build(() => configure(noSelect));
  const nativeNoSel = engine(args);
  build(() => configure(noSelect));
  const oracleNoSel = python(args);
  assert.deepEqual(nativeNoSel.outcome, oracleNoSel.outcome);

  // An escalate event resets counts before it, and updated run_id keeps its first position.
  const afterEscalate =
    [
      baseRows[0],
      baseRows[1],
      JSON.stringify({
        ts: now,
        event: "escalate",
        role: "implementer",
        repo: "orchard",
        ref: "item-7",
      }),
      JSON.stringify({
        ts: now,
        event: "review-round",
        repo: "orchard",
        ref: "item-7",
        run_id: "rev-1",
        base: "aaa",
        head: "bbb",
        result: "findings",
        implementer: "gpt-5",
        finding_classes: { "data-loss": 3 },
      }),
    ].join("\n") + "\n";
  build(() => configure(afterEscalate));
  const nativeReset = engine(args);
  build(() => configure(afterEscalate));
  const oracleReset = python(args);
  assert.ok(!oracleReset.outcome.stdout.includes("escalate --role"), oracleReset.outcome.stdout);
  assert.deepEqual(nativeReset.outcome, oracleReset.outcome);

  // Custom escalation.findings integer threshold applies; float falls back to 3.
  const twoFindings = [baseRows[0], baseRows[1]].join("\n") + "\n";
  build(() => configure(twoFindings, "preferences: {escalation: {findings: 2}}\n"));
  const nativeCustom = engine(args);
  build(() => configure(twoFindings, "preferences: {escalation: {findings: 2}}\n"));
  const oracleCustom = python(args);
  assert.ok(oracleCustom.outcome.stdout.includes("--findings 2"), oracleCustom.outcome.stdout);
  assert.deepEqual(nativeCustom.outcome, oracleCustom.outcome);

  build(() => configure(twoFindings, "preferences: {escalation: {findings: 2.0}}\n"));
  const nativeFloat = engine(args);
  build(() => configure(twoFindings, "preferences: {escalation: {findings: 2.0}}\n"));
  const oracleFloat = python(args);
  assert.ok(!oracleFloat.outcome.stdout.includes("escalate --role"), oracleFloat.outcome.stdout);
  assert.deepEqual(nativeFloat.outcome, oracleFloat.outcome);
});
