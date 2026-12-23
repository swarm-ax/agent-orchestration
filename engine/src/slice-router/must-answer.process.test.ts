import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  chmodSync,
  cpSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";

import { pythonRegex } from "../parity/regex.ts";
import {
  SLICE_A_COMMANDS,
  SLICE_C_COMMANDS,
  dispatchSliceA,
  dispatchSliceC,
  type SliceCResult,
} from "./entry.ts";

// The definition of done for a host without the Python bridge (#618): every command form in
// `host-shape/must-answer.json` runs against a synthetic copy of a real host's shape (repo and
// provider aliases, a local catalog, a ledger with an archive and a gate index, plans, harness
// thread variables, non-ASCII letters). Each row says `handled` or `deferred: <guard>`, and both
// directions fail: a row that starts or stops being handled must be flipped in the same change.
// A handled row must also equal Python in stdout, stderr, exit code and written files.
const here = new URL("./", import.meta.url).pathname;
const root = join(here, "../../../");
const oracle = process.env.ORCH_BIN ?? "";
const orch =
  oracle !== ""
    ? { file: oracle, lead: [] as string[] }
    : { file: "python3", lead: [join(root, "skills/agent-orchestration/scripts/orch.py")] };

type Form = { args: string[]; expect: string };
const forms = JSON.parse(readFileSync(join(here, "host-shape/must-answer.json"), "utf8")) as Form[];

const base = mkdtempSync(join(tmpdir(), "must-answer-"));
after(() => rmSync(base, { recursive: true, force: true }));

// One fixed location, so both runs print and record the same absolute paths.
const box = join(base, "box");
const home = join(box, "home");
const work = join(box, "work");
const bin = join(base, "bin");
mkdirSync(bin);
// No form may reach a real forge.
writeFileSync(join(bin, "gh"), "#!/bin/sh\nexit 1\n");
chmodSync(join(bin, "gh"), 0o755);

// Built from nothing: the runner's own thread and settings variables must not leak in.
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

function build(): void {
  rmSync(box, { recursive: true, force: true });
  cpSync(join(here, "host-shape/home"), home, { recursive: true });
  cpSync(join(here, "host-shape/work"), work, { recursive: true });
  const git = { PATH: env.PATH, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: work, stdio: "ignore", env: git });
}

/** Type, mode and bytes of everything below `dir`, except the checkout's own `.git`. */
function tree(dir: string): Record<string, string> {
  const found: Record<string, string> = {};
  const visit = (path: string, name: string): void => {
    const info = lstatSync(path);
    const mode = (info.mode & 0o7777).toString(8);
    if (info.isDirectory()) {
      found[name] = `dir ${mode}`;
      for (const child of readdirSync(path).sort())
        if (child !== ".git") visit(join(path, child), join(name, child));
    } else if (info.isSymbolicLink()) found[name] = `link ${readlinkSync(path)}`;
    else if (name.endsWith(".lock.sqlite")) found[name] = `lock database ${mode}`;
    else found[name] = `file ${mode} ${readFileSync(path, "utf8")}`;
  };
  visit(dir, ".");
  return found;
}

// Random ids and the clock are the only differences allowed between the two runs.
const NOISE: [RegExp, string][] = [
  [
    pythonRegex(String.raw`\d{4}-\d\d-\d\dT\d\d:\d\d(:\d\d(\.\d+)?)?(Z|[+-]\d\d:\d\d)?`, "g"),
    "<time>",
  ],
  [
    pythonRegex(String.raw`[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}`, "g"),
    "<uuid>",
  ],
  [pythonRegex(String.raw`"idempotency_key": ?"[0-9a-f]{32}"`, "g"), '"idempotency_key":"<key>"'],
];
const scrub = (text: string): string =>
  NOISE.reduce((done, [from, to]) => done.replaceAll(from, to), text);

type Outcome = { code: number | null; stdout: string; stderr: string };
type Run = { outcome: Outcome; files: Record<string, string> };
const scrubbed = ({ outcome, files }: Run): Run => ({
  outcome: {
    code: outcome.code,
    stdout: scrub(outcome.stdout),
    stderr: scrub(outcome.stderr),
  },
  files: Object.fromEntries(Object.entries(files).map(([k, v]) => [k, scrub(v)])),
});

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

function python(command: string, argv: string[]): Run {
  build();
  const done = spawnSync(orch.file, [...orch.lead, command, ...argv], {
    cwd: work,
    encoding: "utf8",
    input: "",
    timeout: 60_000,
    env: { ...env, PYTHONDONTWRITEBYTECODE: "1" },
  });
  const outcome = { code: done.status, stdout: done.stdout, stderr: done.stderr };
  return { outcome, files: tree(box) };
}

void test("the list names every dispatcher command and the everyday ones once", () => {
  const listed = new Set(forms.map((form) => form.args[0]));
  const everyday = ["select", "log", "item", "board", "dispatch-check", "defer", "escalate"];
  for (const command of [...SLICE_A_COMMANDS, ...SLICE_C_COMMANDS, ...everyday])
    assert.ok(listed.has(command), `add a form for ${command} to host-shape/must-answer.json`);
  const rows = forms.map((form) => JSON.stringify(form.args));
  assert.equal(new Set(rows).size, rows.length, "a form is listed twice");
});

for (const { args, expect } of forms) {
  const [command = "", ...argv] = args;
  void test(args.join(" "), () => {
    build();
    const initial = tree(box);
    const result = port(command, argv);
    const files = tree(box);
    if (result.status === "defer") {
      const why = result.reason.replaceAll(box, "<box>");
      assert.ok(
        expect.startsWith("deferred: ") && why.includes(expect.slice("deferred: ".length)),
        `the row says "${expect}" but the engine deferred: ${why}`,
      );
      assert.deepEqual(files, initial, "a deferred form must leave the host unchanged");
      return;
    }
    assert.equal(expect, "handled", "the engine now handles this form; flip its row");
    const outcome = { code: result.exitCode, stdout: result.stdout, stderr: result.stderr };
    assert.deepEqual(scrubbed({ outcome, files }), scrubbed(python(command, argv)));
  });
}
