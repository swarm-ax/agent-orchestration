import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import assert from "node:assert/strict";

import { runDispatchCheck, type DispatchEnv } from "./entry.ts";
import { flags, lines, receipt, root, sandbox, type Fields } from "./verdict-harness.process.test.ts";

// Admission differential: identity evidence changes between the first read and the write.
// `orch.py` refuses a relevant change (`validate_effect`); the engine must never admit there.
// `VERDICT=stale` marks a native answer that differs from a Python run started after the change.
const ADMIT = String.raw`
import os, subprocess, sys
scripts = os.environ["SCRIPTS"]
sys.path.insert(0, scripts)
import orch
module = orch._sibling_module("orch_identity_admission")
original = module.validate_effect
done = []
def validate_effect(core, **kw):
    if not done:
        done.append(1)
        open(os.environ["CALLED"], "w").write("1")
        subprocess.run(["sh", "-c", os.environ["MUTATE"]], check=True)
    return original(core, **kw)
module.validate_effect = validate_effect
sys.argv = ["orch.py", *sys.argv[1:]]
sys.exit(orch.main())
`;
const row = (event: string, over: Fields = {}): string =>
  JSON.stringify({ ...receipt(), event, run_id: "later-1", ts: "2026-03-02T11:30:00+00:00", ...over });
const append = (text: string): string => `printf '%s\\n' '${text}' >> "$AOHOME/ledger.jsonl"`;
const asset = (py: string): string =>
  `python3 -c 'import os,sys;p=os.environ["AOHOME"]+"/assets.yaml";s=open(p).read();${py};open(p,"w").write(s)'`;

const mutations: [string, string, string][] = [
  ["relevant", "assets policy value", asset('s=s.replace("pay_per_use: never","pay_per_use: ask")')],
  ["relevant", "assets model added", asset('s=s.replace("models: [claude-opus-5-5]","models: [claude-opus-5-5, claude-sonnet-5-5]")')],
  ["relevant", "AGENTS.md policy line", `printf -- '- Extra: x\\n' >> "$WORK/AGENTS.md"`],
  ["relevant", "AGENTS.md touched", `touch -d '2027-01-01' "$WORK/AGENTS.md"`],
  ["relevant", ".agents policy created", `mkdir -p "$WORK/.agents" && printf '## Orchestration\\n' > "$WORK/.agents/orchestration.md"`],
  ["relevant", "git config", `git -C "$WORK" config core.abbrev 12`],
  ["relevant", "git remote url", `git -C "$WORK" remote set-url origin https://github.com/o/other.git`],
  ["relevant", "git HEAD", `git -C "$WORK" symbolic-ref HEAD refs/heads/other`],
  ["relevant", "packed-refs created", `printf '# pack-refs\\n' > "$WORK/.git/packed-refs"`],
  ["relevant", "implementation row", append(row("implementation", { role: "implementer" }))],
  ["relevant", "review-round row", append(row("review-round", { round: 1, outcome: "findings" }))],
  ["relevant", "second select-receipt", append(row("select-receipt"))],
  ["relevant", "complete row", append(row("complete"))],
  ["relevant", "assets model replaced", asset('s=s.replace("models: [claude-opus-5-5]","models: [claude-sonnet-5-5]")')],
  ["relevant", "assets providers removed", asset('s=s.split("providers:")[0]+"providers: []\\n"')],
  ["relevant", "select-receipt other rung", append(row("select-receipt", { rung: "claude:claude-sonnet-5-5@high", candidates: ["claude:claude-sonnet-5-5@high"] }))],
  ["relevant", "policy repo name changed", `sed -i 's/Repo-name: r$/Repo-name: zz/' "$WORK/AGENTS.md"`],
  ["relevant", "receipt ref repointed", `sed -i 's/github.com-o-r#12/github.com-o-r#13/g;s/"item_id":"12"/"item_id":"13"/' "$AOHOME/ledger.jsonl"`],
  ["irrelevant", "usage row", append(row("usage"))],
  ["irrelevant", "other ref row", append(row("implementation", { ref: "github.com-o-r#99", ref_identity: undefined }))],
  ["irrelevant", "other repo row", append(row("friction", { repo: "zz", ref: "zz-1", ref_identity: undefined }))],
  ["irrelevant", "assets updated key", asset('s=s+"updated: 2027-01-01\\n"')],
  ["irrelevant", "assets touched", `touch -d '2027-01-01' "$AOHOME/assets.yaml"`],
  ["irrelevant", "plan file", `mkdir -p "$AOHOME/plans" && printf '# P\\n' > "$AOHOME/plans/p.md"`],
  ["irrelevant", "unrelated checkout file", `printf x > "$WORK/unrelated.txt"`],
];

const added = (home: string, before: string): string =>
  JSON.stringify(
    readFileSync(join(home, "ledger.jsonl"), "utf8")
      .slice(before.length)
      .split("\n")
      .filter((l) => l.startsWith("{") && !l.includes('"later-1"'))
      .map((l) => {
        const { idempotency_key: _k, ts: _t, ...rest } = JSON.parse(l) as Fields;
        return rest;
      }),
  );

for (const role of ["reviewer", "implementer"]) {
  for (const point of ["beforeLock", "insideLock"] as const) {
    for (const [kind, name, mutate] of mutations) {
      void test(`${role} | ${point} | ${kind} | ${name}`, () => {
        const base = realpathSync(mkdtempSync(join(tmpdir(), "admit-")));
        try {
          const spec = { name, ledger: lines(receipt({ role })) };
          const [a, b] = ["a", "b"].map((side) => {
            spawnSync("mkdir", [join(base, side)]);
            return sandbox(spec, join(base, side));
          });
          const before = readFileSync(join(a!.home, "ledger.jsonl"), "utf8");
          const env: DispatchEnv = { cwd: a!.cwd, assetsPath: join(a!.home, "assets.yaml"), repoRoot: a!.work, env: a!.env };
          let ran = false;
          let reloads = 0;
          const out = runDispatchCheck(flags(), env, {
            onReload: () => reloads++,
            [point]: (attempt: number) => {
              if (attempt !== 0 || ran) return;
              ran = true;
              const run = spawnSync("sh", ["-c", mutate], { env: { ...a!.env, AOHOME: a!.home, WORK: a!.work } });
              if (run.status !== 0) throw new Error(String(run.stderr));
            },
          });
          const called = join(base, "called");
          const py = spawnSync("python3", ["-c", ADMIT, "dispatch-check", ...flags()], {
            cwd: b!.cwd,
            encoding: "utf8",
            env: { ...b!.env, SCRIPTS: join(root, "skills/agent-orchestration/scripts"), MUTATE: mutate, CALLED: called, AOHOME: b!.home, WORK: b!.work },
          });
          spawnSync("mkdir", [join(base, "c")]);
          const c = sandbox(spec, join(base, "c"));
          const pre = spawnSync("sh", ["-c", mutate], { env: { ...c.env, AOHOME: c.home, WORK: c.work } });
          assert.equal(pre.status, 0, String(pre.stderr));
          const fresh = c.python(flags());
          const native =
            out.status === "defer"
              ? { exit: "defer", rows: added(a!.home, before), out: out.reason }
              : { exit: out.exitCode, rows: added(a!.home, before), out: out.stdout };
          const same = native.exit === py.status && native.out === py.stdout && native.rows === added(b!.home, before);
          const rows = (s: string): number => (JSON.parse(s) as unknown[]).length;
          const matchesFresh =
            native.exit === fresh.status && native.out === fresh.stdout && native.rows === added(c.home, before);
          const freshness = out.status === "defer" ? "deferred" : matchesFresh ? "fresh" : "stale";
          const verdict =
            !ran || !existsSync(called)
              ? "NOT-EXERCISED"
              : same
                ? "same"
                : out.status === "defer"
                  ? rows(native.rows) === 0
                    ? "native-defers"
                    : "DEFER-AFTER-WRITE"
                  : native.exit === 0 && py.status !== 0
                    ? "NATIVE-ADMITS"
                    : "differ";
          console.log(
            `RESULT\t${role}\t${point}\t${kind}\t${name}\t${verdict}\tnative=${String(native.exit)}/${rows(native.rows)} py=${py.status}/${rows(added(b!.home, before))} reloads=${reloads} freshness=${freshness} python-fresh=${fresh.status}/${rows(added(c.home, before))}\t${verdict === "same" ? "" : JSON.stringify([native.out, py.stdout, py.stderr.slice(-300)])}`,
          );
          assert.ok(verdict === "same" || verdict === "native-defers", verdict);
        } finally {
          rmSync(base, { recursive: true, force: true });
        }
      });
    }
  }
}
