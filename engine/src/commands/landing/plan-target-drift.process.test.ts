import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs, { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join, resolve } from "node:path";
import { test, type TestContext } from "node:test";

import { runWithoutPython } from "../shared/standalone.ts";
import { landCheckCmd } from "./entry-p9b.ts";
import {
  cleanRow,
  git,
  github,
  makeAdapter,
  makeRepoFixture,
} from "./node-compositor-fixture.test.ts";

const SCRIPTS = resolve(import.meta.dirname, "../../../../skills/agent-orchestration/scripts");
const REF = "refs/remotes/origin/main";
const TARGET = "github.com/org/demo#7";
const STALE = "existing";

const PYTHON = `import os, subprocess, sys
scripts, repo, update = sys.argv[1:4]
sys.path.insert(0, scripts)
import orch
admission = orch._sibling_module("orch_identity_admission")
validate = admission.validate_effect
def fetch(core):
    validate(core)
    if update:
        subprocess.run(["git", "-C", repo, "update-ref", *update.split(" ")], check=True)
admission.validate_effect = fetch
sys.argv = [os.path.join(scripts, "orch.py"), "land-check", *sys.argv[4:]]
sys.exit(orch.main())
`;

function fixture(t: TestContext, external = false) {
  const fx = makeRepoFixture("## Orchestration\n- Repo-name: demo\n- Land: squash merge\n");
  const { dir, repo, assets, base, head } = fx;
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const [bin, work, out] = [join(dir, "bin"), join(dir, "work"), join(dir, "out")];
  mkdirSync(bin);
  writeFileSync(assets, "  landing:\n    merge_queue: off\n", { flag: "a" });
  const [calls, adapterCalls] = [join(dir, "calls"), join(dir, "adapter-calls")];
  const env = {
    ...github({ ...fx, bin, calls }, false, true),
    AO_NO_DAEMON: "1",
    LANG: "C.UTF-8",
  };
  const [ledger, receipt] = [join(work, "ledger.jsonl"), join(out, "receipt")];
  const args = ["--repo", repo, "--ledger", ledger, "--assets", assets, "--write-receipt", receipt];
  const live = { repo: "github.com/org/demo", target: TARGET, base, head, base_ref: "main" };
  const adapter = external
    ? makeAdapter(
        join(dir, "adapter"),
        `open(${JSON.stringify(adapterCalls)}, "a").write("call\\n")\nprint(json.dumps(${JSON.stringify(live)}))`,
      )
    : "github";
  args.push("--target", TARGET, "--adapter", adapter);
  args.push("--ref", TARGET, "--risk", "low", "--plan-ref", "plan-x");
  const ref = "plan-x";
  const local = { kind: "local", version: 1, namespace: "demo", local_id: ref };
  const common = { repo: "demo", ref, ref_identity: local };
  const author = { event: "implementation", role: "implementer", model: "gpt-5.4", base, head };
  const rows = [
    { ...common, ...author },
    { ...cleanRow(ref, base, head, "r"), ...common },
  ];
  const tip = git(repo, ["commit-tree", `${base}^{tree}`, "-p", base, "-m", "other lane"]);
  assert.equal(git(repo, ["merge-base", head, tip]), base);
  const reset = () => {
    for (const each of [work, out]) {
      rmSync(each, { recursive: true, force: true });
      mkdirSync(each);
    }
    git(repo, ["update-ref", REF, base]);
    writeFileSync(adapterCalls, "");
    writeFileSync(receipt, STALE);
    writeFileSync(ledger, rows.map((row) => JSON.stringify(row) + "\n").join(""));
  };
  const python = (update: string) => {
    const argv = ["-c", PYTHON, SCRIPTS, repo, update, ...args];
    const options = { cwd: repo, encoding: "utf8", timeout: 40_000 } as const;
    const res = spawnSync("python3", argv, { ...options, env: { ...env, AO_ENGINE: "python" } });
    return { exitCode: res.status, stdout: res.stdout, stderr: res.stderr };
  };
  const native = () =>
    (external ? runWithoutPython : <T>(run: () => T) => run())(() =>
      landCheckCmd(["land-check", ...args], { cwd: repo, env }),
    );
  return {
    config: join(repo, ".git/config"),
    adapterCalls: () => readFileSync(adapterCalls, "utf8"),
    native,
    python,
    receipt,
    repo,
    reset,
    tip,
  };
}

// The effect guard stamps the refs and then reads the Git configuration. Nothing later reads it,
// so the last read before the rename is after every check of the ref in that guard.
function observed<T>(
  t: TestContext,
  fx: ReturnType<typeof fixture>,
  onRead: (n: number) => void,
  run: () => T,
) {
  const { openSync, renameSync } = fs;
  let [reads, last] = [0, 0];
  const opened = t.mock.method(fs, "openSync", (...args: Parameters<typeof openSync>) => {
    if (args[0] === fx.config) onRead(++reads);
    return openSync(...args);
  });
  const renamed = t.mock.method(fs, "renameSync", (...args: Parameters<typeof renameSync>) => {
    if (args[1] === fx.receipt) last = reads;
    renameSync(...args);
  });
  syncBuiltinESMExports();
  try {
    return { result: run(), last };
  } finally {
    opened.mock.restore();
    renamed.mock.restore();
    syncBuiltinESMExports();
  }
}

for (const external of [false, true])
  for (const packed of [false, true])
    for (const change of ["moves", "is deleted"])
      void test(`no receipt when the ${packed ? "packed" : "loose"} target ref ${change} after the effect check${external ? " for an external adapter" : ""}`, (t) => {
        const fx = fixture(t, external);
        const update = change === "moves" ? `${REF} ${fx.tip}` : `-d ${REF}`;
        const message = `${REF} changed before writing the landing receipt`;
        const reset = () => {
          fx.reset();
          if (packed) git(fx.repo, ["pack-refs", "--all"]);
        };
        reset();
        const admitted = fx.python("");
        assert.equal(admitted.exitCode, 0, admitted.stdout + admitted.stderr);
        reset();
        const oracle = fx.python(update);
        assert.equal(oracle.exitCode, 3, JSON.stringify(oracle));
        assert.ok(oracle.stdout.includes(message), oracle.stdout);
        assert.equal(readFileSync(fx.receipt, "utf8"), STALE);

        reset();
        const clean = observed(t, fx, () => undefined, fx.native);
        assert.deepEqual(clean.result, { status: "handled", ...admitted });
        if (external) assert.ok(fx.adapterCalls().length > 0, "external adapter was not invoked");
        assert.ok(clean.last > 0);
        assert.notEqual(readFileSync(fx.receipt, "utf8"), STALE);

        reset();
        let moved = false;
        const fetch = (n: number) => {
          if (n !== clean.last) return;
          git(fx.repo, ["update-ref", ...update.split(" ")]);
          moved = true;
        };
        const { result } = observed(t, fx, fetch, fx.native);
        assert.ok(moved);
        if (external) assert.ok(fx.adapterCalls().length > 0, "external adapter was not invoked");
        assert.deepEqual(result, { status: "handled", ...oracle });
        assert.equal(readFileSync(fx.receipt, "utf8"), STALE);
      });

for (const place of ["refs/remotes", "refs/remotes/origin", REF, "packed-refs"])
  void test(`a plan publishes through a linked ${place} and holds once the target moves`, (t) => {
    const fx = fixture(t);
    fx.reset();
    if (place === "packed-refs") git(fx.repo, ["pack-refs", "--all"]);
    const [link, moved] = [join(fx.repo, ".git", place), join(fx.repo, "../moved")];
    fs.renameSync(link, moved);
    fs.symlinkSync(moved, link);
    const admitted = fx.python("");
    assert.equal(admitted.exitCode, 0, admitted.stdout + admitted.stderr);
    writeFileSync(fx.receipt, STALE);
    const clean = observed(t, fx, () => undefined, fx.native);
    assert.deepEqual(clean.result, { status: "handled", ...admitted });
    assert.notEqual(readFileSync(fx.receipt, "utf8"), STALE);
    writeFileSync(fx.receipt, STALE);
    const fetch = (n: number) => {
      if (n === clean.last) writeFileSync(join(fx.repo, ".git", REF), fx.tip + "\n");
    };
    const { result } = observed(t, fx, fetch, fx.native);
    assert.ok(result.status === "handled" && result.exitCode === 3, JSON.stringify(result));
    assert.ok(result.stdout.includes(`${REF} changed before writing`), result.stdout);
    assert.equal(readFileSync(fx.receipt, "utf8"), STALE);
  });
