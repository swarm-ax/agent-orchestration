// A landing whose Git calls are counted by a wrapper on PATH, so that one action can run at a named
// call in Python, in the Node command and in a native binary alike.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { TestContext } from "node:test";

import { PROCESS_HANG_TIMEOUT_MS } from "../../../tooling/process-timeout.fixture.ts";
import { findings, ref, setup } from "./full-range-fixture.process.test.ts";
import { cleanRow } from "./node-compositor-fixture.test.ts";

const ORCH = resolve(import.meta.dirname, "../../../../skills/agent-orchestration/scripts/orch.py");
export const STALE = "existing";
type Row = Record<string, unknown>;
/** `policy` is the last policy read, after the chain row; `final` is the last Git call of all. */
export type Step = readonly [at: "policy" | "final" | number, action: string];
export type Outcome = {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  receipt: string;
  rows: Row[];
  fired: number;
  calls: string[];
};
export const SHAPES = ["chain", "two merges", "exact", "contained merge", "linear"] as const;
export type Shape = (typeof SHAPES)[number];

export function publication(t: TestContext, shape: Shape) {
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
  return { ...fx, run, actions, base, head };
}

export const chainRows = (out: Outcome): Row[] =>
  out.rows
    .filter((r) => r["event"] === "merge-review-chain")
    .map(({ ts: _ts, idempotency_key: _key, ...rest }) => rest);
