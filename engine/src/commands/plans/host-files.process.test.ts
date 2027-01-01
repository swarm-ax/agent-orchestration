import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";

import { guardDefer } from "../../../tooling/parity/write-guard.ts";
import { PROCESS_HANG_TIMEOUT_MS } from "../../../tooling/process-timeout.fixture.ts";
import { comparable } from "../../../tooling/test-fixtures/lock-files.fixture.ts";
import type { CommandResult } from "../shared/result.ts";
import {
  runPlansDecide,
  runPlansItem,
  runPlansPause,
  runPlansReopen,
  runPlansResume,
  type PlansEnv,
} from "./entry.ts";

// Differential parity for the plan commands over host files: an assets file with text beyond ASCII,
// and plans reached through links. Both sandboxes run orch.py and the port; a `defers` case must
// hand over, write nothing, and the oracle is not run for it.
const root = new URL("../../../../", import.meta.url).pathname;
const oracle = process.env.ORCH_BIN ?? "";
const orch =
  oracle !== ""
    ? { file: oracle, lead: [] as string[] }
    : { file: "python3", lead: [join(root, "skills/agent-orchestration/scripts/orch.py")] };
const python = dirname(execFileSync("which", ["python3"], { encoding: "utf8" }).trim());
const PATH = `${python}:/bin`;
const NOW = ["--now", "2026-02-03T04:05:06+00:00"];

const text = (records = "", state = "pendiente"): string =>
  [
    "# Plan — señal",
    "",
    "## Current state",
    "Owner thread: t-1",
    records,
    "",
    "| ID | Item | State | PR / issue | Needs owner | Threads | Note | After | Updated |",
    "| --- | --- | --- | --- | --- | --- | --- | --- | --- |",
    `| a | Revisión | ${state} |  | yes: ¿sí? |  |  |  |  |`,
    "",
    "## History",
    "",
  ].join("\n");
/** A pause lists the children of a Threads column, so its plans have none. */
const childless = text()
  .replace(" Threads |", "")
  .replace("| --- | --- | --- | --- | --- | --- |", "| --- | --- | --- | --- | --- |")
  .replace("yes: ¿sí? |  |", "yes: ¿sí? |");
const paused = text('<!-- orch:paused {"plan": "x"} -->');
const closed = text("<!-- orch:closed 2026-01-02T03:04:05+00:00 -->");
const ASSETS = [
  "# Preferencias del dueño",
  "preferences:",
  "  board:",
  "    state_prefixes: {pending: [pendiente], needs-owner: [te necesita], blocked: [bloqueado]}",
  "providers:",
  "  - id: codex",
  "    name: Proveedor — principal",
  "",
].join("\n");

type Case = {
  name: string;
  command: string;
  args: string[];
  /** Files below the assets directory (`HOME`) or, under `work/`, the working directory. */
  files: Record<string, string>;
  /** Links by the same naming: path -> target. */
  links?: Record<string, string>;
  /** Links whose target is stored as written. */
  raw?: Record<string, string>;
  defers?: string;
};

const assets = { "home/assets.yaml": ASSETS };
const local = (body: string): Record<string, string> => ({ ...assets, "work/p.md": body });
/** The plan lives in a hidden folder outside the assets directory and `plans/p.md` links to it. */
const stored = (body: string, extra: Record<string, string> = assets) => ({
  files: { ...extra, "store/.dot/plans/p.md": body },
  links: { "home/plans/p.md": "store/.dot/plans/p.md" },
});
const workLink = (body: string, extra: Record<string, string> = {}) => ({
  files: { ...extra, "work/.store/real.md": body },
  links: { "work/p.md": "work/.store/real.md" },
});

const pause = ["--plan", "p", "--reason", "waiting"];
const localPause = ["--plan", "p.md", "--reason", "waiting"];
const waiting = (ref: string, need: string, extra = ""): string =>
  `${ASSETS}followups:\n  - kind: resume\n    ref: "${ref}"\n    needs: ${need}\n    recorded_at: "2099-01-01T00:00:00+00:00"\n${extra}`;
const ownerOnly = text('<!-- orch:paused {"item b": "waiting"} -->').replace(
  "yes: ¿sí? |  |",
  "yes: ¿sí? | t-1 |",
);
const localModel =
  "models:\n  - {id: fixture-model, family: openai, cost: flat, rating: estimated}\n";
const cases: Case[] = [
  {
    name: "pause lists a due followup offered by a local catalog model",
    command: "pause",
    args: localPause,
    files: {
      ...local(childless),
      "home/assets.yaml": waiting("a", "fixture-model"),
      "home/catalog.local.yaml": localModel,
    },
  },
  {
    name: "pause omits a local model barred by the catalog",
    command: "pause",
    args: localPause,
    files: {
      ...local(childless),
      "home/assets.yaml": waiting("a", "fixture-model"),
      "home/catalog.local.yaml": localModel.replace("estimated", "unrated"),
    },
  },
  {
    name: "pause keeps a scheduled resume off the cancellation list",
    command: "pause",
    args: localPause,
    files: {
      ...local(ownerOnly),
      "home/assets.yaml": waiting("a", "any", '    after: "2099-01-01T00:00:00+00:00"\n'),
    },
  },
  {
    name: "pause an item excludes its owner and preserves another pause",
    command: "pause",
    args: [...localPause, "--item", "a"],
    files: { ...local(ownerOnly), "home/assets.yaml": waiting("a", "any") },
  },
  {
    name: "pause matches the assigned owner thread for an item follow-up",
    command: "pause",
    args: [...localPause, "--item", "a"],
    files: {
      ...local(ownerOnly),
      "home/assets.yaml": waiting("unrelated", "any", "    thread: t-1\n"),
    },
  },
  {
    name: "pause omits a followup when its model's partition is exhausted",
    command: "pause",
    args: localPause,
    files: {
      ...local(childless),
      "home/assets.yaml": waiting("a", "fixture-model").replace(
        "followups:",
        "    aliases: {t3: [account-codex]}\n    groups: [{name: group, models: [fixture-model], window: 7d, status: exhausted}]\nfollowups:",
      ),
      "home/catalog.local.yaml": localModel,
    },
  },
  {
    name: "pause honors an available model partition alongside scoped aliases",
    command: "pause",
    args: localPause,
    files: {
      ...local(childless),
      "home/assets.yaml": waiting("a", "fixture-model").replace(
        "followups:",
        "    aliases: {t3: [account-codex]}\n    groups: [{name: group, models: [fixture-model], window: 7d, status: ok}]\nfollowups:",
      ),
      "home/catalog.local.yaml": localModel,
    },
  },
  {
    name: "pause refuses a missing item with Python's diagnostic",
    command: "pause",
    args: [...localPause, "--item", "absent"],
    files: local(childless),
  },
  {
    name: "pause refuses an unknown item ID on a legacy Items table",
    command: "pause",
    args: [...localPause, "--item", "a"],
    files: local(childless.replace("| ID |", "| Code |")),
  },
  {
    name: "pause with a thread snapshot defers before locking",
    command: "pause",
    args: localPause,
    files: { ...local(childless), "work/p.threads.json": "{}" },
    defers: "child threads",
  },
  {
    name: "pause with a non-owner child",
    command: "pause",
    args: localPause,
    files: local(ownerOnly.replace("| t-1 |", "| t-2 |")),
  },
  {
    name: "pause lists due followups with active emergency approvals",
    command: "pause",
    args: localPause,
    files: {
      ...local(childless),
      "home/assets.yaml": waiting("a", "any").replace(
        "  board:",
        "  approved_emergency: [codex:*]\n  board:",
      ),
    },
  },
  {
    name: "pause with an unmodeled group model list defers before locking",
    command: "pause",
    args: localPause,
    files: {
      ...local(childless),
      "home/assets.yaml": waiting("a", "any").replace(
        "followups:",
        "    groups: [{name: g, window: 7d, models: invalid}]\nfollowups:",
      ),
    },
    defers: "followup offers",
  },
  ...[
    { field: "ref", replace: (yaml: string) => yaml.replace('ref: "a"', "ref: [a]") },
    { field: "thread", replace: (yaml: string) => yaml + "    thread: [t-1]\n" },
    {
      field: "numeric thread",
      replace: (yaml: string) => yaml + "    thread: 5\n",
      deferred: "thread",
    },
    {
      field: "kind",
      deferred: "kind",
      replace: (yaml: string) => yaml.replace("kind: resume", "kind: 5"),
    },
    {
      field: "decimal kind",
      deferred: "kind",
      replace: (yaml: string) => yaml.replace("kind: resume", "kind: 5.0"),
    },
    {
      field: "nested kind",
      replace: (yaml: string) => yaml.replace("kind: resume", "kind: {label: [a, true]}"),
    },
  ].map(({ field, replace, deferred }) => ({
    ...(deferred === undefined ? {} : { defers: `followup ${deferred} needs Python` }),
    name: `pause with a nontext followup ${field}`,
    command: "pause",
    args: localPause,
    files: { ...local(childless), "home/assets.yaml": replace(waiting("a", "any")) },
  })),
  { name: "pause with assets", command: "pause", args: localPause, files: local(childless) },
  { name: "resume with assets", command: "resume", args: ["--plan", "p.md"], files: local(paused) },
  {
    name: "resume an item on a linked plan with assets",
    command: "resume",
    args: ["--plan", "p", "--item", "a"],
    ...stored(text('<!-- orch:paused {"item a": "waiting"} -->')),
  },
  { name: "reopen with assets", command: "plan", args: ["reopen", "p.md"], files: local(closed) },
  { name: "pause a linked plan", command: "pause", args: pause, ...stored(childless) },
  { name: "resume a linked plan", command: "resume", args: ["--plan", "p"], ...stored(paused) },
  { name: "reopen a linked plan", command: "plan", args: ["reopen", "p"], ...stored(closed) },
  {
    name: "pause a linked plan in the working directory",
    command: "pause",
    args: ["--plan", "p.md", "--reason", "r"],
    ...workLink(childless),
  },
  {
    name: "reopen a linked plan in the working directory",
    command: "plan",
    args: ["reopen", "p.md"],
    ...workLink(closed),
  },
  {
    name: "item edits a linked plan and names it by its slug",
    command: "item",
    args: ["p", "a", "--state", "in progress", "--no-needs-owner", ...NOW],
    ...stored(text()),
  },
  {
    name: "item ready reads a linked plan",
    command: "item",
    args: ["ready", "p"],
    ...stored(text()),
  },
  {
    name: "decide answers a linked plan by name",
    command: "decide",
    args: ["p", "a", "yes", "--source", "t-9", ...NOW],
    ...stored(text()),
  },
  {
    name: "pause beside an empty followups list",
    command: "pause",
    args: localPause,
    files: { "home/assets.yaml": `${ASSETS}followups: []\n`, "work/p.md": childless },
  },
  {
    name: "pause beside a followup",
    command: "pause",
    args: localPause,
    files: { "home/assets.yaml": `${ASSETS}followups:\n  - ref: a\n`, "work/p.md": childless },
    defers: "undated entry",
  },
  {
    name: "pause beside a harness overlay",
    command: "pause",
    args: localPause,
    files: { "home/assets.yaml": `${ASSETS}harnesses: {}\n`, "work/p.md": childless },
    defers: "not modelled",
  },
  {
    name: "reopen under a Board policy override",
    command: "plan",
    args: ["reopen", "p.md"],
    files: { ...local(closed), "work/AGENTS.md": '## Orchestration\n- Board: {"language":"es"}\n' },
    defers: "Board",
  },
  {
    name: "decide beside a gate index",
    command: "decide",
    args: ["p", "a", "yes", ...NOW],
    ...stored(text(), { ...assets, "home/ledger.jsonl.gates.json": "{}" }),
  },
  {
    name: "a link to a plan under a path beyond ASCII",
    command: "pause",
    args: pause,
    files: { ...assets, "store/señal/p.md": text() },
    links: { "home/plans/p.md": "store/señal/p.md" },
  },
  {
    name: "ready refuses a missing plan after an absolute dangling link and parent segment",
    command: "item",
    args: ["ready", "dangling/../p.md"],
    files: local(childless),
    raw: { "work/dangling": "/no/such/target/xyz" },
  },
  {
    name: "ready finds the plan beside a dangling link target",
    command: "item",
    args: ["ready", "dangling/../p.md"],
    files: { ...assets, "work/sub/p.md": childless },
    raw: { "work/dangling": "sub/missing" },
  },
  {
    name: "a dangling link in the plans directory",
    command: "pause",
    args: pause,
    files: assets,
    links: { "home/plans/p.md": "store/gone.md" },
    defers: "dangling",
  },
  {
    name: "a link to a directory",
    command: "plan",
    args: ["reopen", "p"],
    files: { ...assets, "store/d/x": "" },
    links: { "home/plans/p.md": "store/d" },
    defers: "plain file",
  },
];

// `dirlink/..` is `store` for the kernel and Python, and the link's own folder for a textual join.
const chain = (folder: string): Record<string, string> => ({
  [`${folder}/dirlink`]: `${folder
    .split("/")
    .map(() => "..")
    .join("/")}/store/inner`,
});
const inner = { "store/inner/keep": "" };
const numbered = childless.replace("| pendiente |  |", "| pendiente | #1 |");
cases.push(
  {
    name: "a link chain through a linked folder",
    command: "pause",
    args: ["--plan", "q.md", "--reason", "r"],
    files: { ...assets, ...inner, "work/target.md": childless, "store/target.md": childless },
    raw: { ...chain("work"), "work/q.md": "dirlink/../target.md" },
  },
  {
    name: "a relative link that climbs out of the plans directory",
    command: "pause",
    args: pause,
    files: { ...assets, "store/p.md": childless },
    raw: { "home/plans/p.md": "../../store/p.md" },
  },
  {
    name: "a link to a plan named .md",
    command: "pause",
    args: pause,
    files: { ...assets, "store/.md": childless },
    links: { "home/plans/p.md": "store/.md" },
    defers: "named .md",
  },
  {
    name: "a gate index behind a ledger link chain",
    command: "decide",
    args: ["p.md", "a", "yes", ...NOW],
    files: {
      ...local(childless),
      ...inner,
      "home/real.jsonl": "",
      "store/real.jsonl": "",
      "store/real.jsonl.gates.json": "{}",
    },
    raw: { ...chain("home"), "home/ledger.jsonl": "dirlink/../real.jsonl" },
    defers: "gate index",
  },
  {
    name: "a decision route behind a link chain",
    command: "item",
    args: ["p.md", "a", "--no-needs-owner", ...NOW],
    files: {
      ...local(numbered.replace("t-1", "t-1\nRepo: o/r")),
      ...inner,
      "home/plans/o.md": "x\n",
      "store/o.md": numbered.replace("t-1", "t-2\nRepo: o/r"),
    },
    raw: { ...chain("home/plans"), "home/plans/z.md": "dirlink/../o.md" },
    defers: "decision route",
  },
  {
    name: "a plan slug behind a link chain",
    command: "item",
    args: ["p.md", "a", "--state", "in progress", "--no-needs-owner", ...NOW],
    files: { ...local(childless), ...inner, "home/plans/o.md": "x\n", "store/o.md": "x\n" },
    raw: { ...chain("home/plans"), "home/plans/p.md": "dirlink/../o.md" },
  },
);

function build(spec: Case): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "host-files-")));
  for (const name of ["home", "work"]) mkdirSync(join(dir, name));
  for (const [name, body] of Object.entries(spec.files)) {
    mkdirSync(dirname(join(dir, name)), { recursive: true });
    writeFileSync(join(dir, name), body);
  }
  for (const [name, target] of Object.entries(spec.links ?? {})) {
    mkdirSync(dirname(join(dir, name)), { recursive: true });
    symlinkSync(join(dir, target), join(dir, name));
  }
  for (const [name, target] of Object.entries(spec.raw ?? {})) {
    mkdirSync(dirname(join(dir, name)), { recursive: true });
    symlinkSync(target, join(dir, name));
  }
  return dir;
}
function tree(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const name of readdirSync(dir, { recursive: true }).map(String).sort()) {
    const path = join(dir, name);
    const info = lstatSync(path);
    if (info.isSymbolicLink()) out[name] = `link ${readlinkSync(path).replace(dir, "<box>")}`;
    else if (info.isFile())
      out[name] =
        `${(info.mode & 0o7777).toString(8)} ${comparable(name, readFileSync(path).toString("latin1"))}`;
  }
  return out;
}

const runners: Record<string, (args: readonly string[], env: PlansEnv) => CommandResult> = {
  pause: runPlansPause,
  resume: runPlansResume,
  plan: runPlansReopen,
  item: runPlansItem,
  decide: runPlansDecide,
};

for (const spec of cases) {
  await test(spec.name, { timeout: PROCESS_HANG_TIMEOUT_MS }, () => {
    const [mine, theirs] = [build(spec), build(spec)];
    try {
      const env: PlansEnv = {
        cwd: join(mine, "work"),
        assetsPath: join(mine, "home/assets.yaml"),
        home: join(mine, "home"),
        repoRoot: join(mine, "work"),
        env: {
          HOME: join(mine, "home"),
          PATH,
          LANG: "C.UTF-8",
          AGENT_ORCHESTRATION_ASSETS: join(mine, "home/assets.yaml"),
        },
      };
      const before = tree(mine);
      const run = runners[spec.command];
      assert.ok(run !== undefined);
      const actual = guardDefer([spec.command, ...spec.args], () => run(spec.args, env));
      if (spec.defers !== undefined) {
        assert.equal(actual.status, "defer", JSON.stringify(actual));
        assert.ok(JSON.stringify(actual).includes(spec.defers), JSON.stringify(actual));
        assert.deepEqual(tree(mine), before);
        return;
      }
      assert.equal(actual.status, "handled", JSON.stringify(actual));
      const py = spawnSync(orch.file, [...orch.lead, spec.command, ...spec.args], {
        cwd: join(theirs, "work"),
        encoding: "utf8",
        env: {
          HOME: join(theirs, "home"),
          PATH,
          LANG: "C.UTF-8",
          AGENT_ORCHESTRATION_ASSETS: join(theirs, "home/assets.yaml"),
          _AO_HANDED_OFF: "1",
        },
      });
      const same = (out: string, dir: string): string => out.replaceAll(dir, "<box>");
      assert.equal(same(actual.stdout, mine), same(py.stdout, theirs));
      assert.equal(actual.stderr, py.stderr);
      assert.equal(actual.exitCode, py.status);
      assert.deepEqual(tree(mine), tree(theirs));
    } finally {
      rmSync(mine, { recursive: true, force: true });
      rmSync(theirs, { recursive: true, force: true });
    }
  });
}
