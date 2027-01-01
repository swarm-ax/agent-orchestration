import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";

import { guardDefer } from "../../../tooling/parity/write-guard.ts";
import { PROCESS_HANG_TIMEOUT_MS } from "../../../tooling/process-timeout.fixture.ts";
import { comparable } from "../../../tooling/test-fixtures/lock-files.fixture.ts";
import { runPlanCheck } from "../../commands-plans/entry.ts";
import {
  runPlansDecide,
  runPlansItem,
  runPlansPause,
  runPlansReopen,
  runPlansResume,
  type PlansEnv,
} from "./entry.ts";

// Differential parity for plan writers on UTF-8 plans with non-ASCII arguments: identical sandboxes
// run orch.py and the handler. A `defers` case writes nothing.
const root = new URL("../../../../", import.meta.url).pathname;
const oracle = process.env.ORCH_BIN ?? "";
const orch =
  oracle !== ""
    ? { file: oracle, lead: [] as string[] }
    : { file: "python3", lead: [join(root, "skills/agent-orchestration/scripts/orch.py")] };
const PATH = `${dirname(execFileSync("which", ["python3"], { encoding: "utf8" }).trim())}:/bin`;
const NOW = ["--now", "2026-02-03T04:05:06+02:00"];
const PROSE = "áéíóúñ—«»";

const plan = (rows: string[], extra: string[] = []): string =>
  [
    "# Plan \u2014 poda",
    "",
    "## Current state",
    "Owner thread: t-1",
    ...extra,
    "",
    "| ID | Item | State | PR / issue | Needs owner | Threads | Note | After | Updated | Decisions |",
    "| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |",
    ...rows,
    "",
  ].join("\n");
const said =
  '[{"at": "2026-01-02T03:04:05.000000+00:00", "text": "s\u00ed \u2014 ya", "source": "t-9"}]';
const WIDE = plan(
  [
    `| a | Caf\u00e9 \u2014 \u00abse\u00f1al\u00bb | pendiente | #1 | no | t-2 | a\u00f1o \u2705 |  |  | ${said} |`,
    "| b | \u00c1rbol | pending | #2 | yes: \u00bfhoy? |  |  |  |  |  |",
    "| c | \u03a9 \u0436 \u6f22\u5b57 | pending |  | no |  |  |  |  |  |",
  ],
  ["- Fase: poda \u2192 primera"],
);

type Run = typeof runPlansItem;
const RUN: Readonly<Record<string, Run>> = {
  item: runPlansItem,
  decide: runPlansDecide,
  pause: runPlansPause,
  resume: runPlansResume,
  plan: runPlansReopen,
  "plan-check": runPlanCheck,
};
type Case = {
  name: string;
  command: string;
  args: string[];
  text?: string;
  file?: string;
  env?: Record<string, string>;
  assets?: string;
  defers?: boolean;
};
const item = (name: string, args: string[], extra: Partial<Case> = {}): Case => ({
  name,
  command: "item",
  args: ["p.md", ...args, ...NOW],
  ...extra,
});
const defers = (name: string, extra: Partial<Case>, args = ["c", "--note", "x"]): Case =>
  item(name, args, { defers: true, ...extra });

const cases: Case[] = [
  {
    name: "close writes a non-ASCII closing reason",
    command: "plan",
    args: ["close", "p.md", "--note", PROSE, ...NOW],
  },
  {
    name: "reopen edits a non-ASCII filename and preserves its closing reason",
    command: "plan",
    args: ["reopen", `${PROSE}.md`],
    file: `${PROSE}.md`,
    text: plan([], ["<!-- orch:closed 2026-01-02T03:04:05+00:00 -->", `- Closure note: ${PROSE}`]),
  },
  {
    name: "decide writes and prints non-ASCII decision text",
    command: "decide",
    args: ["p.md", "b", PROSE, "--source", "t-9", ...NOW],
  },
  {
    name: "plan-check prints a non-ASCII filename and row warning",
    command: "plan-check",
    args: [`${PROSE}.md`],
    file: `${PROSE}.md`,
    text: plan([`| a | ${PROSE} | pending | | maybe | | | | | |`]),
  },
  item("an ASCII note", ["a", "--note", "x"]),
  item("a note", ["a", "--note", "se\u00f1al \u2192 \u00ablista\u00bb | \u2705"]),
  item("match by title", ["\u00c1rbol", "--note", "ya"]),
  item("a new row takes the UTF-8 digest", ["Podar el \u00e1rbol", "--new"]),
  item("json", ["c", "--json", "--note", "\u00f1"]),
  item("a long title is cut by code points", ["\u00f1".repeat(200), "--new"]),
  item("decisions are read back", ["a"]),
  item("a custom state word", ["c", "--state", "en curso"], {
    assets: "preferences:\n  board:\n    state_prefixes: {in-progress: [en curso]}\n",
  }),
  {
    name: "decide appends beside wide text",
    command: "decide",
    args: ["p.md", "b", "yes", "--source", "t-9", ...NOW],
  },
  {
    name: "decide leaves no unblock marker when the warning is off",
    command: "decide",
    args: ["p.md", "b", "yes", "--source", "t-9", ...NOW],
    assets: "preferences:\n  plans:\n    warn_blocked_without_friction: false\n",
  },
  {
    name: "decide routes to a non-ASCII owner thread",
    command: "decide",
    args: ["p.md", "b", "yes", ...NOW],
    text: WIDE.replace("Owner thread: t-1", "Owner thread: hilo-\u00f1"),
  },
  {
    name: "pause a wide plan",
    command: "pause",
    args: ["--plan", "p.md", "--reason", "r"],
    text: "# Plan \u2014 poda\n\n## Current state\nOwner thread: t-1\n- se\u00f1al \u2192 \u2705\n",
  },
  {
    name: "resume keeps an escaped record",
    command: "resume",
    args: ["--plan", "p.md"],
    text: plan([], ['<!-- orch:paused {"plan": "r", "item \\u00f1": "se\\u00f1al"} -->']),
  },
  {
    name: "close a wide plan",
    command: "plan",
    args: ["close", "p.md", "--note", "wrap up", ...NOW],
  },
  {
    name: "reopen a wide plan",
    command: "plan",
    args: ["reopen", "p.md"],
    text: plan(
      [],
      ["<!-- orch:closed 2026-01-02T03:04:05+00:00 -->", "- Closure note: se\u00f1al"],
    ),
  },
  {
    name: "resume refuses a record naming text outside the set",
    command: "resume",
    args: ["--plan", "p.md"],
    text: plan([], ['<!-- orch:paused {"plan": "r", "item \\ud800": "x"} -->']),
    defers: true,
  },
  defers("a combining mark in the plan", { text: `${WIDE}cafe\u0301\n` }),
  defers("an emoji in the plan", { text: `${WIDE}\u{1f331}\n` }),
  defers("a BOM", { text: `\ufeff${WIDE}` }),
  defers("a non-UTF-8 locale", { env: { LANG: "en_US.ISO-8859-1" } }),
  defers("another output encoding", { env: { PYTHONIOENCODING: "latin-1" } }),
  defers("a no-break space in an argument", {}, ["a", "--note", "x\u00a0y"]),
  defers("an undecodable argument", {}, ["a", "--note", "x\ufffd"]),
];

for (const value of ["İ", "ı", "ſ", "K", "\u1c89", "\u9ffd", "🌱", "\u00a0"]) {
  const name = JSON.stringify(value);
  cases.push(
    {
      name: `close defers ${name}`,
      command: "plan",
      args: ["close", "p.md", "--note", value, ...NOW],
      defers: true,
    },
    {
      name: `reopen defers ${name}`,
      command: "plan",
      args: ["reopen", "p.md"],
      text: `${WIDE}${value}\n`,
      defers: true,
    },
    {
      name: `decide defers ${name}`,
      command: "decide",
      args: ["p.md", "b", value, ...NOW],
      defers: true,
    },
    {
      name: `plan-check defers ${name}`,
      command: "plan-check",
      args: ["p.md"],
      text: `${WIDE}${value}\n`,
      defers: true,
    },
  );
}
for (const c of cases.slice(0, 4)) {
  for (const env of [{ LANG: "en_US.ISO-8859-1" }, { PYTHONIOENCODING: "latin-1" }])
    cases.push({ ...c, name: `${c.name} defers with ${Object.keys(env)[0]}`, env, defers: true });
}

type Box = { dir: string; home: string; work: string };
function build(c: Pick<Case, "text" | "assets" | "file">): Box {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "plans-utf8-")));
  const [home, work] = [join(dir, "home"), join(dir, "work")];
  mkdirSync(home);
  mkdirSync(work);
  writeFileSync(join(work, c.file ?? "p.md"), c.text ?? WIDE);
  if (c.assets !== undefined) writeFileSync(join(home, "assets.yaml"), c.assets);
  return { dir, home, work };
}
const tree = (dir: string): Record<string, string> =>
  Object.fromEntries(
    readdirSync(dir, { recursive: true })
      .map(String)
      .sort()
      .filter((name) => lstatSync(join(dir, name)).isFile())
      .map((name) => [name, comparable(name, readFileSync(join(dir, name)).toString("latin1"))]),
  );
const oracleEnv = (box: Box, extra?: Record<string, string>) => ({
  HOME: box.home,
  PATH,
  LANG: "C.UTF-8",
  AGENT_ORCHESTRATION_ASSETS: join(box.home, "assets.yaml"),
  _AO_HANDED_OFF: "1",
  ...extra,
});
const envOf = (box: Box, extra?: Record<string, string>): PlansEnv => ({
  cwd: box.work,
  assetsPath: join(box.home, "assets.yaml"),
  home: box.home,
  repoRoot: box.work,
  env: { PATH, LANG: "C.UTF-8", ...extra },
});

for (const c of cases) {
  await test(c.name, { timeout: PROCESS_HANG_TIMEOUT_MS }, () => {
    const [mine, theirs] = [build(c), build(c)];
    try {
      const run = RUN[c.command];
      assert.ok(run !== undefined);
      const before = [tree(mine.home), tree(mine.work)];
      const actual = guardDefer([c.command, ...c.args], () => run(c.args, envOf(mine, c.env)));
      if (c.defers === true) {
        assert.equal(actual.status, "defer", JSON.stringify(actual));
        assert.deepEqual([tree(mine.home), tree(mine.work)], before);
        return;
      }
      assert.equal(actual.status, "handled", JSON.stringify(actual));
      const py = spawnSync(orch.file, [...orch.lead, c.command, ...c.args], {
        cwd: theirs.work,
        encoding: "utf8",
        env: oracleEnv(theirs, c.env),
      });
      assert.equal(actual.stdout, py.stdout);
      assert.equal(actual.stderr, py.stderr);
      assert.equal(actual.exitCode, py.status);
      assert.deepEqual(tree(mine.home), tree(theirs.home));
      assert.deepEqual(tree(mine.work), tree(theirs.work));
    } finally {
      rmSync(mine.dir, { recursive: true, force: true });
      rmSync(theirs.dir, { recursive: true, force: true });
    }
  });
}

await test(
  "Python and engine writers of a UTF-8 plan lose nothing",
  { timeout: PROCESS_HANG_TIMEOUT_MS },
  async () => {
    const ids = Array.from({ length: 16 }, (_, i) => `r${i}`);
    // With an assets file the engine takes the host route (`itemHost`), under the same lock.
    const box = build({
      text: plan(ids.map((id) => `| ${id} | \u00c1rbol ${id} | pending |  | no |  |  |  |  |  |`)),
      assets: "# poda \u2014 se\u00f1al\npreferences: {}\n",
    });
    const entry = new URL("./entry.ts", import.meta.url).href;
    // A busy or changed plan defers or refuses before a write; such a writer runs again.
    const engine = `
    import { runPlansItem } from ${JSON.stringify(entry)};
    const [work, assets, id] = process.argv.slice(1);
    const env = { cwd: work, assetsPath: assets, home: work, repoRoot: work, env: { PATH: process.env.PATH } };
    let result;
    do result = runPlansItem(["p.md", id, "--note", "se\\u00f1al " + id], env);
    while (result.status === "defer");
    process.exitCode = result.exitCode;`;
    const finish = (command: string, args: string[]): Promise<string> =>
      new Promise((resolve) => {
        const child = spawn(command, args, { cwd: box.work, env: oracleEnv(box), stdio: "pipe" });
        let out = "";
        child.stdout.on("data", (data) => (out += String(data)));
        child.stderr.on("data", (data) => (out += String(data)));
        child.once("close", (code) => resolve(code === 0 ? "" : `${code}: ${out}`));
      });
    try {
      const assets = join(box.home, "assets.yaml");
      const writers = ids.map((id, i) =>
        i % 2 === 0
          ? finish(process.execPath, [
              "--input-type=module",
              "--eval",
              engine,
              box.work,
              assets,
              id,
            ])
          : finish(orch.file, [...orch.lead, "item", "p.md", id, "--note", `se\u00f1al ${id}`]),
      );
      assert.deepEqual((await Promise.all(writers)).filter(Boolean), []);
      const text = readFileSync(join(box.work, "p.md"), "utf8");
      for (const id of ids) assert.ok(text.includes(`| se\u00f1al ${id} |`), id);
    } finally {
      rmSync(box.dir, { recursive: true, force: true });
    }
  },
);
