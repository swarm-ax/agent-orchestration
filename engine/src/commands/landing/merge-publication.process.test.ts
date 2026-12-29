// A merge-chain landing binds its receipt to the ledger and target it approved (#3429 part 5).
// Set AO_TEST_LAND_CHECK_BINARY to run the same cases on a native build.
//
// Change                             | Attempt | Python | Native | Must never happen
// -----------------------------------|---------|--------|--------|------------------
// none, or another remote ref        | first   | 0      | 0      | a second chain row
// origin/main moved or deleted       | first   | 3      | 3      | a receipt for the former target
// blocking review-round after chain  | first   | 3 (1)  | 3      | a receipt over a recorded finding
// another item's finding after chain | first   | 0      | 0      | a hold for an unrelated row
// none, or another remote ref        | retry   | 3 (2)  | 0      | a second chain row
// origin/main moved                  | retry   | 3      | 3      | a receipt for the former target
// blocking review-round              | retry   | 3      | 3      | a receipt over a recorded finding
// (1) Without a chain row Python does not read the ledger again and writes the receipt.
// (2) Python asks for a rerun after any row of the item; the native command decides again.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { test, type TestContext } from "node:test";

import { PROCESS_HANG_TIMEOUT_MS } from "../../../tooling/process-timeout.fixture.ts";
import { findings, ref, setup } from "./full-range-fixture.process.test.ts";
import { cleanRow } from "./node-compositor-fixture.test.ts";

const ORCH = resolve(import.meta.dirname, "../../../../skills/agent-orchestration/scripts/orch.py");
const STALE = "existing";
type Row = Record<string, unknown>;
/** `policy` is the last policy read, after the chain row; `final` is the last Git call of all. */
type Step = readonly [at: "policy" | "final" | number, action: string];
type Outcome = {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  receipt: string;
  rows: Row[];
  fired: number;
  calls: string[];
};
type Shape = "chain" | "two merges" | "exact" | "contained merge" | "linear";

type Action =
  | "move"
  | "delete"
  | "another ref"
  | "locked finding"
  | "clean row"
  | "another item's finding";
type Publication = ReturnType<typeof setup> & {
  run: (command: readonly string[] | "python", steps?: readonly Step[]) => Outcome;
  actions: Record<Action, string>;
};

/** A landing whose Git calls are counted by a wrapper on PATH, so that one action can run at a named
 * call in Python, in the Node command and in a native binary alike. */
function publication(t: TestContext, shape: Shape): Publication {
  const fx = setup(t, '- Review-options: {"max_rounds":20}\n');
  const { git, repo } = fx;
  const at = (sha: string) => git("checkout", "-q", "--detach", sha);
  const readme = (text: string) => {
    writeFileSync(join(repo, "README.md"), text);
    git("commit", "-qam", "edit");
    return git("rev-parse", "HEAD");
  };
  const merge = (other: string) => git("merge", "-q", "--no-ff", other, "-m", "merge");
  let [base, rows]: [string, Row[]] = [fx.base, [fx.first]];
  if (shape === "linear") at(fx.head);
  else {
    at(fx.base);
    if (shape === "exact") {
      base = readme("upstream\n");
      at(fx.head);
      const old = readme("feature\n");
      git("merge", "-q", "--no-ff", "-s", "ours", base, "-m", "merge");
      const head = git("rev-parse", "HEAD");
      rows = [
        { ...cleanRow(ref, fx.base, old, "old-bad"), ...findings },
        cleanRow(ref, base, head, "exact"),
      ];
    } else {
      const first = fx.commit("up1.txt");
      if (shape === "contained merge") {
        at(fx.base);
        fx.commit("side.txt");
        merge(first);
        base = git("rev-parse", "HEAD");
        git("cherry-pick", `${fx.base}..${fx.head}`);
      } else {
        base = shape === "chain" ? first : fx.commit("up2.txt");
        at(fx.head);
        merge(first);
        if (base !== first) merge(base);
      }
    }
  }
  const head = git("rev-parse", "HEAD");
  git("update-ref", "refs/remotes/origin/main", base);
  const moved = git("commit-tree", "-p", base, "-m", "moved", base + "^{tree}");
  const root = resolve(repo, "..");
  const [bin, spy, receipt] = [join(root, "bin"), join(root, "spy"), join(root, "receipt")];
  mkdirSync(bin);
  const pull = { repo: "github.com/org/demo", target: ref, base, head, base_ref: "main" };
  writeFileSync(join(root, "forge"), JSON.stringify({ ...pull, draft: false, merge_queue: false }));
  writeFileSync(
    join(bin, "git"),
    `#!/bin/sh
PATH="\${PATH#*:}"
n=$(($(cat '${spy}/n') + 1))
echo $n > '${spy}/n'
printf '%s\\n' "$(printf '%s' "$*" | tr '\\n' ' ')" >> '${spy}/calls'
if test -e "${spy}/step.$n"; then
  (cd '${repo}' && sh -e "${spy}/step.$n") > '${spy}/log' 2>&1 || exit 97
  echo $n >> '${spy}/fired'
fi
exec git "$@"
`,
    { mode: 0o755 },
  );
  const env = {
    ...fx.env,
    PATH: `${bin}:${fx.env["PATH"] ?? ""}`,
    AO_NO_DAEMON: "1",
    AO_PYTHON_CLI: ORCH,
  };
  const line = (row: Row) => JSON.stringify(row) + "\n";
  const row = (name: string, extra: Row = {}) => {
    const path = join(root, `row-${name}`);
    writeFileSync(path, line({ ...cleanRow(ref, base, head, name), ...extra }));
    return `cat '${path}' >> '${fx.ledger}'`;
  };
  const report = ["--result", "findings", "--finding-class", "false-pass=1", "--evidence", "late"];
  const assets = fx.args[fx.args.indexOf("--assets") + 1] ?? "";
  const range = ["--repo-dir", repo, "--repo-name", "demo", "--base", base, "--head", head];
  const where = ["--ref", ref, "--ledger", fx.ledger, "--assets", assets, "--run-id", "late-block"];
  const late = [ORCH, "review-round", ...where, ...report, ...range].map((s) => `'${s}'`).join(" ");
  const other = { ref: "github.com/org/demo#8", ...findings };
  const actions = {
    move: `git update-ref refs/remotes/origin/main ${moved}`,
    delete: "git update-ref -d refs/remotes/origin/main",
    "another ref": `git update-ref refs/remotes/origin/other ${moved}`,
    "locked finding": `AO_ENGINE=python python3 ${late}`,
    "clean row": row("late-clean"),
    "another item's finding": row("late-other", other),
  };
  const seed = rows.map(line).join("");
  const once = (
    command: readonly string[] | "python",
    steps: readonly (readonly [number, string])[],
  ) => {
    for (const name of readdirSync(root))
      if (name.startsWith("ledger.jsonl.") || name === "spy")
        rmSync(join(root, name), { force: true, recursive: true });
    mkdirSync(spy);
    writeFileSync(join(spy, "n"), "0\n");
    for (const [n, action] of steps) writeFileSync(join(spy, `step.${n}`), action + "\n");
    writeFileSync(fx.ledger, seed);
    writeFileSync(receipt, STALE);
    git("update-ref", "refs/remotes/origin/main", base);
    const [file = "", ...lead] = command === "python" ? ["python3", ORCH] : command;
    const res = spawnSync(file, [...lead, "land-check", ...fx.args], {
      cwd: repo,
      encoding: "utf8",
      timeout: PROCESS_HANG_TIMEOUT_MS,
      env: {
        ...env,
        ...(command === "python"
          ? { AO_ENGINE: "python" }
          : { AO_ENGINE: "ts", AO_ALLOW_PYTHON: "0" }),
      },
    });
    const read = (name: string) => readFileSync(join(spy, name), { encoding: "utf8", flag: "a+" });
    const text = readFileSync(fx.ledger, "utf8");
    assert.ok(text.startsWith(seed));
    return {
      exitCode: res.status,
      stdout: res.stdout,
      stderr: res.stderr,
      receipt: readFileSync(receipt, "utf8"),
      rows: text
        .slice(seed.length)
        .split("\n")
        .filter(Boolean)
        .map((l) => JSON.parse(l) as Row),
      fired: read("fired").split("\n").filter(Boolean).length,
      calls: read("calls").split("\n").filter(Boolean),
    };
  };
  const traced = new Map<string, string[]>();
  /** Each step is placed by a run of the steps before it. */
  const run = (command: readonly string[] | "python", steps: readonly Step[] = []): Outcome => {
    const placed: [number, string][] = [];
    for (const [point, action] of steps) {
      let n = point;
      if (typeof n !== "number") {
        const key = JSON.stringify([command, placed]);
        const calls = traced.get(key) ?? once(command, placed).calls;
        traced.set(key, calls);
        n =
          point === "final"
            ? calls.length
            : calls.findLastIndex(
                (c) => c.includes("ls-tree") && c.endsWith("-- .agents AGENTS.md"),
              ) + 1;
      }
      assert.ok(n > (placed.at(-1)?.[0] ?? 0), `no later ${point} call`);
      placed.push([n, action]);
    }
    const out = once(command, placed);
    traced.set(JSON.stringify([command, placed]), out.calls);
    return out;
  };
  return Object.assign({}, fx, { run, actions, base, head });
}

const chainRows = (out: Outcome): Row[] =>
  out.rows
    .filter((r) => r["event"] === "merge-review-chain")
    .map(({ ts: _ts, idempotency_key: _key, ...rest }) => rest);

const binary = process.env["AO_TEST_LAND_CHECK_BINARY"];
const NODE = [process.execPath, resolve(import.meta.dirname, "../../cli.ts")];
const ENGINES = [["Node", NODE], ...(binary === undefined ? [] : [["the binary", [binary]]])] as [
  string,
  readonly string[],
][];

for (const shape of ["chain", "exact"] as const)
  void test(`${shape}: the receipt is bound to the target and to the ledger after the chain row`, async (t) => {
    const fx = publication(t, shape);
    const { move, delete: remove, ...rows } = fx.actions;
    const chained = shape === "chain" ? 1 : 0;
    const settles = (out: Outcome, steps: readonly Step[], code: number, says: string) => {
      assert.equal(out.fired, steps.length);
      assert.equal(out.exitCode, code, out.stdout + out.stderr);
      assert.ok(out.stdout.includes(says), out.stdout);
      assert.equal(out.receipt === STALE, code !== 0);
      assert.equal(chainRows(out).length, chained);
    };
    const passes = "pass the receipt to the repository's landing process";
    const target = "refs/remotes/origin/main changed before writing the landing receipt";
    const finding = "review findings: late-block";
    const first: [string, Step[], number, string][] = [
      ["no change", [], 0, passes],
      ["another remote ref", [["final", rows["another ref"]]], 0, passes],
      ["another item's finding", [["policy", rows["another item's finding"]]], 0, passes],
      ["a moved target", [["final", move]], 3, target],
      ["a deleted target", [["final", remove]], 3, target],
      ["a blocking review-round", [["policy", rows["locked finding"]]], 3, finding],
    ];
    const again: Step = ["policy", rows["clean row"]];
    const retry: [string, Step[], number, string][] = [
      ["no further change", [again], 0, passes],
      ["another remote ref", [again, ["final", rows["another ref"]]], 0, passes],
      ["a moved target", [again, ["final", move]], 3, target],
      ["a blocking review-round", [again, ["policy", rows["locked finding"]]], 3, finding],
    ];
    for (const [name, steps, code, says] of first) {
      const oracle = fx.run("python", steps);
      const late = says === finding;
      const expected = late && chained === 0 ? 0 : code;
      assert.equal(oracle.exitCode, expected, oracle.stdout + oracle.stderr);
      for (const [engine, command] of ENGINES)
        await t.test(`${engine}, first attempt: ${name}`, () => {
          const out = fx.run(command, steps);
          settles(out, steps, code, says);
          assert.deepEqual(chainRows(out), chainRows(oracle));
          // Python refuses a late finding as changed evidence; the native command names it.
          if (late) return;
          assert.equal(out.receipt, oracle.receipt);
          assert.equal(out.stdout, oracle.stdout);
        });
    }
    for (const [name, steps, code, says] of retry)
      for (const [engine, command] of ENGINES)
        await t.test(`${engine}, retry: ${name}`, () =>
          settles(fx.run(command, steps), steps, code, says),
        );
  });
