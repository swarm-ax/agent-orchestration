import assert from "node:assert/strict";
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { TestContext } from "node:test";

import { pythonRegex } from "../../parity/regex.ts";
import { runWithoutPython } from "../shared/standalone.ts";
import { landCheckCmd } from "./entry-p9b.ts";
import {
  cleanRow,
  github,
  makeAdapter,
  makeRepoFixture,
  runPy,
} from "./node-compositor-fixture.test.ts";

export const SCRIPTS = resolve(
  import.meta.dirname,
  "../../../../skills/agent-orchestration/scripts",
);
const target = "github.com/org/demo#7";
export const ARCHIVE = ".archive-0000000000000001";
export const STALE = "existing";
const RUN_FIELDS = pythonRegex(String.raw`"(ts|idempotency_key)":"[^"]*"`, "g");

export type Row = Readonly<Record<string, unknown>>;

type Ran = { exitCode: number | null; stdout: string; stderr: string };
type More = Record<string, string>;
type Paths =
  | "work"
  | "answer"
  | "second"
  | "assets"
  | "bin"
  | "done"
  | "ledger"
  | "lock"
  | "next"
  | "repo"
  | "receipt";
export type Fixture = Readonly<
  Record<Paths, string> & {
    args: readonly string[];
    env: Readonly<More>;
    rows: Readonly<Record<"common" | "implementation" | "review", Row>> & {
      readonly start: readonly Row[];
    };
    native: (more?: Partial<Parameters<typeof landCheckCmd>[1]>) => ReturnType<typeof landCheckCmd>;
    python: (more?: More) => Ran;
    onSecondRead: (script: string) => void;
    files: () => (readonly [string, string])[];
    forgeCalls: () => string;
    adapterCalls: () => string;
    receiptText: () => string;
    reset: (arriving: readonly Row[], initial?: readonly Row[]) => void;
    seedGate: () => void;
  }
>;

export function fixture(t: TestContext, label = "plan-x", external = false): Fixture {
  const fx = makeRepoFixture("## Orchestration\n- Repo-name: demo\n- Land: squash merge\n");
  const { dir, repo, assets, base, head } = fx;
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const [bin, work, calls, adapterCalls] = [
    join(dir, "bin"),
    join(dir, "work"),
    join(dir, "calls"),
    join(dir, "adapter-calls"),
  ];
  const [next, done] = [join(dir, "next"), join(dir, "done")];
  mkdirSync(bin);
  const env = {
    ...github({ ...fx, bin, calls }, false, true),
    AO_NO_DAEMON: "1",
    LANG: "C.UTF-8",
  };
  writeFileSync(assets, "  landing:\n    merge_queue: off\n", { flag: "a" });
  const [ledger, receipt] = [join(work, "ledger.jsonl"), join(work, "receipt")];
  const lock = ledger + ".reviews.lock.sqlite";
  const args = ["--ref", target, "--target", target, "--repo", repo, "--risk", "low"];
  args.push("--ledger", ledger, "--assets", assets, "--write-receipt", receipt);
  const live = { repo: "github.com/org/demo", target, base, head, base_ref: "main" };
  const [second, answer] = [join(dir, "second.sh"), join(dir, "answer")];
  writeFileSync(answer, JSON.stringify(live));
  const adapter = external
    ? makeAdapter(
        join(dir, "adapter"),
        `if os.path.getsize(${JSON.stringify(calls)}) and os.path.exists(${JSON.stringify(second)}):
    import subprocess
    subprocess.run(["sh", ${JSON.stringify(second)}], stdin=subprocess.DEVNULL)
open(${JSON.stringify(adapterCalls)}, "a").write("call\\n")
open(${JSON.stringify(calls)}, "a").write("live\\n")
print(open(${JSON.stringify(answer)}).read())`,
      )
    : "github";
  args.push("--adapter", adapter, "--plan-ref", label);

  const ref_identity = { kind: "local", version: 1, namespace: "demo", local_id: label };
  const common = { repo: "demo", ref: label, ref_identity };
  const author = { event: "implementation", role: "implementer", model: "gpt-5.4" };
  const implementation = { ...common, ...author, base, head };
  const review = { ...cleanRow(label, base, head, "r"), ...common };
  const start: readonly Row[] = [implementation, review];
  const dump = (rows: readonly Row[]) => rows.map((row) => JSON.stringify(row) + "\n").join("");

  let gate: string | undefined;
  const reset = (arriving: readonly Row[], initial = start) => {
    for (const path of [work, next, done]) rmSync(path, { recursive: true, force: true });
    mkdirSync(work);
    writeFileSync(calls, "");
    writeFileSync(adapterCalls, "");
    writeFileSync(receipt, STALE);
    writeFileSync(lock, "", { mode: 0o600 });
    writeFileSync(ledger, dump(initial));
    if (gate !== undefined) writeFileSync(ledger + ".gates.json", gate);
    writeFileSync(next, dump(arriving));
  };
  const onSecondRead = (script: string): void => {
    writeFileSync(second, script);
    const gh = join(bin, "gh");
    const run = `#!/bin/sh\ncase "$*" in */pulls/*) [ ! -s '${calls}' ] || sh '${second}';; esac\n`;
    if (!external) writeFileSync(gh, readFileSync(gh, "utf8").replace("#!/bin/sh\n", run));
  };
  const files: Fixture["files"] = () =>
    readdirSync(work)
      .sort()
      .filter((name) => !name.includes(".sqlite"))
      .map((name) => [
        name,
        readFileSync(join(work, name), "utf8").replaceAll(RUN_FIELDS, '"$1":""'),
      ]);
  const native = (more: Partial<Parameters<typeof landCheckCmd>[1]> = {}) =>
    (external ? runWithoutPython : <T>(run: () => T) => run())(() =>
      landCheckCmd(["land-check", ...args], {
        cwd: repo,
        env: { ...env, ...more.env },
        ...(more.private ? { private: more.private } : {}),
      }),
    );
  const python = (more: Record<string, string> = {}) => runPy(args, repo, { ...env, ...more });
  const seedGate = () => {
    reset([], [...start, { ...common, event: "review-cap", decision: "ask" }]);
    assert.equal(python().exitCode, 3);
    gate = readFileSync(ledger + ".gates.json", "utf8");
  };
  const receiptText = () => readFileSync(receipt, "utf8");
  const forgeCalls = () => readFileSync(calls, "utf8");
  const readAdapterCalls = () => readFileSync(adapterCalls, "utf8");
  const paths = { work, answer, second, assets, bin, done, ledger, lock, next, repo };
  const rows = { common, implementation, review, start };
  return {
    ...paths,
    receipt,
    args,
    env,
    onSecondRead,
    files,
    forgeCalls,
    adapterCalls: readAdapterCalls,
    native,
    python,
    receiptText,
    reset,
    rows,
    seedGate,
  };
}

/** A scope receipt and its review, both recorded by the real commands. */
export function recorded(fx: Fixture, author: string, claimed: string, reviewer: string): string {
  const { base, head } = fx.rows.implementation as Readonly<Record<"base" | "head", string>>;
  const at = `--ref plan-x --base ${base} --head ${head} --ledger '${fx.ledger}' --assets '${fx.assets}'`;
  const orch = `AO_ENGINE=python python3 '${SCRIPTS}/orch.py'`;
  return `${orch} scope ${at} --repo '${fx.repo}' --author ${author} --author-role implementer &&
    ${orch} review-round ${at} --repo-dir '${fx.repo}' --repo-name demo --run-id r1 --result clean \\
      --reviewer ${reviewer} --implementer ${claimed} --evidence checked`;
}

/** A real Python writer, run to its end at a chosen read of the landing. */
export const WRITERS = ["a blocking round", "a cap ask", "an author run"] as const;
type Writer = (typeof WRITERS)[number];
function writer(fx: Fixture, name: Writer): string {
  const { base, head } = fx.rows.implementation as Readonly<Record<"base" | "head", string>>;
  const at = `--ref plan-x --ledger '${fx.ledger}' --assets '${fx.assets}'`;
  const orch = `AO_ENGINE=python python3 '${SCRIPTS}/orch.py'`;
  if (name === "a blocking round")
    return `${orch} review-round ${at} --run-id r2 --result findings \
      --finding-class regression-vs-base --evidence late --repo-name demo \
      --repo-dir '${fx.repo}' --base ${base} --head ${head}`;
  if (name === "an author run")
    return `${orch} log ${at} --event complete --role implementer --run-id r \
      --outcome incomplete --effective codex:gpt-5.4@high --repo demo`;
  writeFileSync(
    fx.done + ".py",
    `import sys
sys.path.insert(0, ${JSON.stringify(SCRIPTS)})
import orch
base = orch._sibling_module("orch_landing_base")
with base.reviews_lock(orch, ${JSON.stringify(fx.ledger)}):
    orch._append_ledger(${JSON.stringify(fx.ledger)}, {"event": "review-cap", "repo": "demo", "ref": "plan-x", "decision": "ask"})
`,
  );
  return `AO_ENGINE=python python3 '${fx.done}.py'`;
}

type Change = "append" | "replace" | "rotate" | "churn" | "twice" | Writer;
/** The shell step of a change. It leaves `next` once it has nothing more to add. */
function step(fx: Fixture, change: Change): string {
  const { done, ledger, next } = fx;
  switch (change) {
    case "append":
      return `cat '${next}' >> '${ledger}' && mv '${next}' '${done}'`;
    case "replace":
      return `cp '${next}' '${ledger}.new' && mv '${ledger}.new' '${ledger}' && mv '${next}' '${done}'`;
    case "rotate":
      return `mv '${ledger}' '${ledger}${ARCHIVE}' && mv '${next}' '${ledger}' && touch '${done}'`;
    case "churn":
      return `cat '${next}' >> '${ledger}' && echo x >> '${done}'`;
    case "twice":
      return `head -n 1 '${next}' >> '${ledger}' && sed -i 1d '${next}' && echo x >> '${done}'
      [ -s '${next}' ] || rm '${next}'`;
    case "a blocking round":
    case "a cap ask":
    case "an author run":
      return `mv '${next}' '${done}' && ${writer(fx, change)} > '${done}' 2>&1
      rm -rf '${done}.work' && cp -r '${fx.work}' '${done}.work' && rm -f '${done}.work'/.orch-*`;
  }
}

export const POINTS = ["the policy read", "the second forge read"] as const;
/** Runs the change after the approval: the lock was taken and is free again. */
export function changeBeforeReceipt(
  fx: Fixture,
  change: Change,
  point: (typeof POINTS)[number] = "the policy read",
): void {
  rmSync(fx.lock, { force: true });
  const free = `import sqlite3, sys
db = sqlite3.connect(sys.argv[1], timeout=0)
db.execute("BEGIN EXCLUSIVE")
db.rollback()`;
  const hook = `if [ -e '${fx.lock}' ] && [ -e '${fx.next}' ] && python3 -c '${free}' '${fx.lock}' 2>/dev/null; then
    ${step(fx, change)}
  fi`;
  if (point === "the second forge read") return fx.onSecondRead(hook);
  writeFileSync(
    join(fx.bin, "git"),
    `#!/bin/sh
case "$*" in
*ls-tree*".agents AGENTS.md"*)
  ${hook};;
esac
PATH="\${PATH#*:}" exec git "$@"
`,
    { mode: 0o755 },
  );
}
