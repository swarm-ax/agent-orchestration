// The single snapshot tick (`tick-single.ts`) against `orch.py` on the must-answer synthetic host:
// the answered shapes byte for byte, every other shape deferred before any lock or write.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import {
  appendFileSync,
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import test, { after } from "node:test";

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
      timeout: 60_000,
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

const answered: ReadonlyArray<readonly [string, () => void]> = [
  ["the fixture", () => {}],
  ["a plan with no hold", unpaused],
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
  [
    "a thread on the held item",
    [],
    () => writeFileSync(snapshot, threads(owner.replace("item-7", "item-9"))),
  ],
  ["a paused plan", [], () => edit(plan, '"item item-9"', '"plan"')],
  ["a stale plan", [], () => utimesSync(plan, 1_700_000_000, 1_700_000_000)],
  ["a child plan", [], () => writeFileSync(join(work, "child.md"), "- Reports to: t-1\n")],
  ["tick preferences", [], () => edit(assets, "preferences:\n", "preferences:\n  tick: {}\n")],
  [
    "a review that found something",
    [],
    () =>
      appendFileSync(
        ledger,
        `{"ts":"${now}","event":"review-round","repo":"orchard","ref":"item-7","result":"findings"}\n`,
      ),
  ],
  ["a malformed snapshot", [], () => writeFileSync(snapshot, "{")],
  [
    "dispatch receipts",
    ["--managed"],
    () => writeFileSync(join(work, "harvest.md.dispatch.json"), "{}\n"),
  ],
  [
    "a finished managed plan",
    ["--managed"],
    () => {
      unpaused();
      edit(plan, "| Podar el cerezo     | pendiente |", "| Podar el cerezo     | hecho     |");
      edit(plan, "| Regar el huerto     | pendiente |", "| Regar el huerto     | hecho     |");
    },
  ],
];

for (const [name, flags, change] of deferred)
  void test(`defers ${name} without writing`, () => {
    build(change);
    const before = tree(box);
    const run = engine([...flags, "harvest.threads.json"]);
    assert.equal(run.outcome.code, null, run.outcome.stdout);
    assert.deepEqual(tree(box), before);
  });

// A tick of the same snapshot wrote its state while this one waited for the lock.
void test("reads the state a concurrent tick left under the lock", async () => {
  build(() => {});
  const first = engine(["--managed", "harvest.threads.json"]);
  assert.equal(first.outcome.code, 0, first.outcome.stderr);
  const written = readFileSync(state, "utf8");
  rmSync(state);
  const holder = spawn(
    "python3",
    [
      "-c",
      "import sqlite3,sys,time,os\n" +
        "db=sqlite3.connect(sys.argv[1],isolation_level=None); db.execute('BEGIN IMMEDIATE')\n" +
        "print('locked',flush=True); time.sleep(1)\n" +
        "open(sys.argv[2],'w').write(sys.argv[3]); os.chmod(sys.argv[2],0o600); db.execute('COMMIT')\n",
      state + ".lock.sqlite",
      state,
      written,
    ],
    { env, stdio: ["ignore", "pipe", "inherit"] },
  );
  const closed = new Promise((done) => holder.on("close", done));
  await new Promise((done) => holder.stdout.once("data", done));
  const second = engine(["--managed", "harvest.threads.json"]);
  await closed;
  assert.equal(
    second.outcome.stdout,
    "action: hold item harvest/item-9 until the owner resumes it\n",
  );
  assert.equal(readFileSync(state, "utf8"), written);
});
