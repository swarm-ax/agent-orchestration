import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import test, { after } from "node:test";

import {
  SLICE_A_COMMANDS,
  SLICE_C_COMMANDS,
  dispatchSliceA,
  dispatchSliceC,
  type SliceCResult,
} from "./entry.ts";
import { documentedForms, formWords } from "./host-shape/documented.ts";
import {
  commit,
  comparableFile,
  scrub,
  tree,
  written,
  type Ran,
  type Tree,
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
const orch =
  oracle !== ""
    ? { file: oracle, lead: [] as string[] }
    : { file: "python3", lead: [join(root, "skills/agent-orchestration/scripts/orch.py")] };

type Form = { args: string[]; expect: string; stage?: number; retired?: string };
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

// The engine runs in this process and Python in a child: both must see exactly this environment, so
// the runner's own thread, settings and `TZ` variables are removed here, not only from the child's.
const env: Record<string, string> = {
  PATH: `${bin}:${process.env.PATH ?? ""}`,
  HOME: home,
  XDG_STATE_HOME: join(home, ".local/state"),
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
function build(): { base: string; head: string } {
  rmSync(box, { recursive: true, force: true });
  cpSync(join(here, "host-shape/home"), home, { recursive: true });
  cpSync(join(here, "host-shape/work"), work, { recursive: true });
  const state = join(home, ".config/agent-orchestration");
  // Made here: the compiler comparison rejects a committed link among the engine sources.
  symlinkSync("../../../notes/shared-plan.md", join(state, "plans/irrigation.md"));
  const ledger = join(state, "ledger.jsonl");
  const rows = readFileSync(ledger, "utf8").replaceAll("{box}", box).replaceAll("{now}", now);
  writeFileSync(ledger, rows);
  // Git keeps no directory or private file modes, and the receipt store requires both.
  const receipts = `${ledger}.receipts`;
  chmodSync(receipts, 0o700);
  for (const name of readdirSync(receipts)) chmodSync(join(receipts, name), 0o600);
  return commit(work, env.PATH ?? "");
}

const within = (names: readonly string[], name: string): boolean => names.includes(name);

function port(command: string, argv: string[]): SliceCResult {
  const route = {
    assets: { preferences: { runtime: { engine: "ts" } } },
    env,
    nativeAvailable: true,
    nodeAvailable: true,
  };
  const dispatch = within(SLICE_A_COMMANDS, command) ? dispatchSliceA : dispatchSliceC;
  return dispatch(command, argv, { cwd: work, route });
}

type Outcome = { code: number | null; stdout: string; stderr: string };
type Run = { outcome: Outcome; files: Tree; ran: Ran };

/** Runs `act` on the built host, and keeps what it left and when it ran. */
function observe(args: string[], act: () => Outcome): Run {
  const input = [...args, ...Object.values(tree(box))].join("\n");
  const start = Math.floor(Date.now() / 1000) * 1000;
  const outcome = act();
  const ran = { start, end: Date.now(), input };
  return { outcome, files: written(box, work, env.PATH ?? ""), ran };
}

function python(command: string, argv: string[]): Run {
  build();
  return observe(argv, () => {
    const done = spawnSync(orch.file, [...orch.lead, command, ...argv], {
      cwd: work,
      encoding: "utf8",
      input: "",
      timeout: 60_000,
      env: { ...env, PYTHONDONTWRITEBYTECODE: "1" },
    });
    return { code: done.status, stdout: done.stdout, stderr: done.stderr };
  });
}

// Python rebuilds these from the ledger; the engine reads and writes none (#1708, decision 2).
const derived = (name: string): boolean =>
  name.includes("/ledger.jsonl") && name.endsWith("-cache.json");

function comparable({ outcome, files, ran }: Run): Pick<Run, "outcome" | "files"> {
  return {
    outcome: {
      ...outcome,
      stdout: scrub(outcome.stdout, ran),
      stderr: scrub(outcome.stderr, ran),
    },
    files: Object.fromEntries(
      Object.entries(files)
        .filter(([name]) => !derived(name))
        .map(([name, text]) => [name, comparableFile(name, text, ran)]),
    ),
  };
}

const REFUSAL_LINES = ["error:", "action:", "note:", "usage:"];

/** Exit 1 or 2 with nothing but error, usage and next-step lines: the command answered nothing. */
function refusal({ code, stdout, stderr }: Outcome): boolean {
  if (code !== 1 && code !== 2) return false;
  return `${stdout}${stderr}`
    .split("\n")
    .every(
      (line) =>
        line === "" ||
        REFUSAL_LINES.some((start) => line.startsWith(start)) ||
        line.startsWith("orch.py ") ||
        line.startsWith(" "),
    );
}

void test("the list covers every dispatcher command and every documented form", () => {
  const listed = new Set(forms.map((form) => form.args[0]));
  for (const command of [...SLICE_A_COMMANDS, ...SLICE_C_COMMANDS])
    assert.ok(listed.has(command), `add a form for ${command} to host-shape/must-answer.json`);
  // Each mention's flags, selector values and subcommand must meet in one row. Other values are
  // picked by hand; prose naming a flag without its command is not seen.
  const has = (command: string, words: string[]): boolean =>
    forms.some(
      ({ args }) => args[0] === command && words.every((word) => formWords(args).includes(word)),
    );
  const missing = documentedForms(join(root, "skills/agent-orchestration"), listed).filter(
    ([command, ...words]) => !has(command, words),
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

for (const { args, expect, stage } of forms) {
  void test(args.join(" "), () => {
    const shas = build();
    const [command = "", ...argv] = args.map((arg) =>
      arg.replaceAll("{base}", shas.base).replaceAll("{head}", shas.head).replaceAll("{box}", box),
    );
    const initial = tree(box);
    let result: SliceCResult | undefined;
    const engine = observe(argv, () => {
      result = port(command, argv);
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
    const actual = refusal(engine.outcome) ? "handled: refusal" : "handled";
    assert.equal(expect, actual, "the engine's answer changed kind; flip its row");
    assert.deepEqual(comparable(engine), comparable(python(command, argv)));
  });
}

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
