import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { appendFileSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { pythonRegex } from "../parity/regex.ts";
import { runDispatchCheck } from "./entry.ts";
import type { DispatchEnv } from "./result.ts";
import {
  flags,
  lines,
  paused,
  pull,
  receipt,
  ref,
  round,
  rounds,
  sandbox,
  shasOf,
  type Fields,
} from "./verdict-harness.process.test.ts";

// Contract `fast(S0 -> S1) == fresh(S1)`: identity or guard evidence changes between the first
// read and the write. The oracle is `orch.py` started after the change: the engine answers the
// same (exit, output, rows) or defers without writing, so it never admits stale evidence.
const row = (event: string, over: Fields = {}): string =>
  JSON.stringify({
    ...receipt(),
    event,
    run_id: "later-1",
    ts: "2026-03-02T11:30:00+00:00",
    ...over,
  });
const append = (text: string): string => `printf '%s\\n' '${text}' >> "$AOHOME/ledger.jsonl"`;
const asset = (py: string): string =>
  `python3 -c 'import os,sys;p=os.environ["AOHOME"]+"/assets.yaml";s=open(p).read();${py};open(p,"w").write(s)'`;

const plan = (files: Record<string, string>): string =>
  `mkdir -p "$AOHOME/plans" && printf '%s' '${String(files["plans/p.md"])}' > "$AOHOME/plans/p.md"`;
const heldGate = JSON.stringify({
  [`dispatch-check:r/${ref}`]: {
    gate: "dispatch-check",
    ref: `r/${ref}`,
    reason: "settings-mismatch",
    inputs: "0".repeat(64),
    grants: {},
    retry_after: null,
    followups: [],
  },
});

const mutations: [string, string, string, Fields[]?][] = [
  [
    "relevant",
    "assets policy value",
    asset('s=s.replace("pay_per_use: never","pay_per_use: ask")'),
  ],
  [
    "relevant",
    "assets model added",
    asset(
      's=s.replace("models: [claude-opus-5-5]","models: [claude-opus-5-5, claude-sonnet-5-5]")',
    ),
  ],
  ["relevant", "AGENTS.md policy line", `printf -- '- Extra: x\\n' >> "$WORK/AGENTS.md"`],
  ["relevant", "AGENTS.md touched", `touch -d '2027-01-01' "$WORK/AGENTS.md"`],
  [
    "relevant",
    ".agents policy created",
    `mkdir -p "$WORK/.agents" && printf '## Orchestration\\n' > "$WORK/.agents/orchestration.md"`,
  ],
  ["relevant", "git config", `git -C "$WORK" config core.abbrev 12`],
  [
    "relevant",
    "git remote url",
    `git -C "$WORK" remote set-url origin https://github.com/o/other.git`,
  ],
  ["relevant", "git HEAD", `git -C "$WORK" symbolic-ref HEAD refs/heads/other`],
  ["relevant", "packed-refs created", `printf '# pack-refs\\n' > "$WORK/.git/packed-refs"`],
  ["relevant", "implementation row", append(row("implementation", { role: "implementer" }))],
  ["relevant", "review-round row", append(row("review-round", { round: 1, outcome: "findings" }))],
  ["relevant", "second select-receipt", append(row("select-receipt"))],
  ["relevant", "complete row", append(row("complete"))],
  [
    "relevant",
    "assets model replaced",
    asset('s=s.replace("models: [claude-opus-5-5]","models: [claude-sonnet-5-5]")'),
  ],
  ["relevant", "assets providers removed", asset('s=s.split("providers:")[0]+"providers: []\\n"')],
  [
    "relevant",
    "select-receipt other rung",
    append(
      row("select-receipt", {
        rung: "claude:claude-sonnet-5-5@high",
        candidates: ["claude:claude-sonnet-5-5@high"],
      }),
    ),
  ],
  [
    "relevant",
    "policy repo name changed",
    `sed -i 's/Repo-name: r$/Repo-name: zz/' "$WORK/AGENTS.md"`,
  ],
  [
    "relevant",
    "receipt ref repointed",
    `sed -i 's/github.com-o-r#12/github.com-o-r#13/g;s/"item_id":"12"/"item_id":"13"/' "$AOHOME/ledger.jsonl"`,
  ],
  [
    "relevant",
    "avoided model",
    asset(
      's=s.replace("pay_per_use: never","pay_per_use: never\\n  models:\\n    avoid: [claude-opus-5-5]")',
    ),
  ],
  [
    "relevant",
    "verification off",
    asset('s=s.replace("pay_per_use: never","pay_per_use: never\\n  dispatch:\\n    verify: off")'),
  ],
  [
    "relevant",
    "assets round cap lowered",
    asset('s=s.replace("pay_per_use: never","pay_per_use: never\\n  review:\\n    max_rounds: 1")'),
    rounds(1),
  ],
  ["relevant", "skill version pin", `printf -- '- Skill-version: 999.0.0\\n' >> "$WORK/AGENTS.md"`],
  [
    "relevant",
    "repository round cap lowered",
    `printf -- '- Review-options: {"max_rounds": 1}\\n' >> "$WORK/AGENTS.md"`,
    rounds(1),
  ],
  ["relevant", "plan pause of the ref", plan(paused("ref o/r#12", "#12"))],
  ["relevant", "plan pause of the plan", plan(paused("plan", "#12"))],
  ["relevant", "gate hold", `printf '%s' '${heldGate}' > "$AOHOME/ledger.jsonl.gates.json"`],
  [
    "relevant",
    "round reaching the cap",
    append(JSON.stringify({ ...rounds(3)[2], run_id: "later-1" })),
    rounds(2),
  ],
  [
    "relevant",
    "conflicting select bind",
    append(
      row("select", {
        rung: "claude:claude-sonnet-5-5@high",
        candidates: ["claude:claude-sonnet-5-5@high"],
      }),
    ),
  ],
  ["irrelevant", "usage row", append(row("usage"))],
  [
    "irrelevant",
    "other ref row",
    append(row("implementation", { ref: "github.com-o-r#99", ref_identity: undefined })),
  ],
  [
    "irrelevant",
    "other repo row",
    append(row("friction", { repo: "zz", ref: "zz-1", ref_identity: undefined })),
  ],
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

const windows = [
  ["reviewer", "beforeLock"],
  ["reviewer", "insideLock"],
  ["implementer", "insideLock"],
] as const;

for (const [role, point] of windows) {
  for (const [kind, name, mutate, earlier = []] of mutations) {
    void test(`${role} | ${point} | ${kind} | ${name}`, () => {
      const base = realpathSync(mkdtempSync(join(tmpdir(), "admit-")));
      try {
        const spec = { name, ledger: lines(receipt({ role }), ...earlier) };
        const boxAt = (side: string) => {
          spawnSync("mkdir", [join(base, side)]);
          return sandbox(spec, join(base, side));
        };
        const a = boxAt("a");
        const before = readFileSync(join(a.home, "ledger.jsonl"), "utf8");
        const env: DispatchEnv = {
          cwd: a.cwd,
          assetsPath: join(a.home, "assets.yaml"),
          repoRoot: a.work,
          env: a.env,
        };
        const args = flags({ "--assets": "../home/assets.yaml" });
        let ran = false;
        const out = runDispatchCheck(args, env, {
          [point]: (attempt: number) => {
            if (attempt !== 0 || ran) return;
            ran = true;
            const run = spawnSync("sh", ["-c", mutate], {
              env: { ...a.env, AOHOME: a.home, WORK: a.work },
            });
            if (run.status !== 0) throw new Error(String(run.stderr));
          },
        });
        const c = boxAt("c");
        const pre = spawnSync("sh", ["-c", mutate], {
          env: { ...c.env, AOHOME: c.home, WORK: c.work },
        });
        assert.equal(pre.status, 0, String(pre.stderr));
        const fresh = c.python(args);
        const rows = (text: string): unknown[] => JSON.parse(text) as unknown[];
        const written = added(a.home, before);
        assert.ok(ran, "the change did not happen");
        if (out.status === "defer")
          assert.deepEqual(rows(written), [], `deferred after a write: ${out.reason}`);
        else
          assert.deepEqual(
            [out.exitCode, out.stdout, out.stderr, written],
            [fresh.status, fresh.stdout, fresh.stderr, added(c.home, before)],
          );
        if (fresh.status !== 0) assert.ok(!written.includes('"event":"select"'), "stale admission");
      } finally {
        rmSync(base, { recursive: true, force: true });
      }
    });
  }
}

void test("a bound re-check verifies the journal on the serialized attempt too", () => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "admit-")));
  try {
    const {
      cwd,
      home,
      work,
      env: vars,
    } = sandbox({ name: "bound", ledger: lines(receipt()) }, base);
    const env: DispatchEnv = {
      cwd,
      assetsPath: join(home, "assets.yaml"),
      repoRoot: work,
      env: vars,
    };
    assert.equal(runDispatchCheck(flags(), env).status, "handled");
    const ledger = join(home, "ledger.jsonl");
    let expected = readFileSync(ledger, "utf8");
    let serialized = false;
    const out = runDispatchCheck(flags(), env, {
      insideLock: (attempt) => {
        const tail = lines(round({ event: "dispatch-check", run_id: "other-" + attempt }));
        appendFileSync(ledger, tail);
        expected += tail;
      },
      onReload: (_attempt, last) => {
        if (!last) return;
        serialized = true;
        appendFileSync(env.assetsPath, "\n");
      },
    });
    assert.ok(serialized, "the serialized attempt did not run");
    assert.deepEqual(out, { status: "defer", reason: "the ledger changed meanwhile" });
    assert.equal(readFileSync(ledger, "utf8"), expected);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

void test("cross-repo object appearing after the first read cannot admit stale evidence", () => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "admit-object-")));
  try {
    const object = "hello\n";
    const hash = spawnSync("git", ["hash-object", "--stdin"], { input: object, encoding: "utf8" });
    assert.equal(hash.status, 0);
    const foreign = {
      ...rounds(1)[0],
      repo: "other",
      ref: "#12",
      ref_identity: undefined,
      base: hash.stdout.trim(),
    };
    const spec = { name: "object appears", history: ["r"], ledger: lines(receipt(), foreign) };
    const box = (name: string) => {
      spawnSync("mkdir", [join(base, name)]);
      return sandbox(spec, join(base, name));
    };
    const a = box("a");
    const b = box("b");
    const add = (work: string) => {
      const result = spawnSync("git", ["-C", work, "hash-object", "-w", "--stdin"], {
        input: object,
        encoding: "utf8",
      });
      assert.equal(result.status, 0, result.stderr);
    };
    const before = readFileSync(join(a.home, "ledger.jsonl"), "utf8");
    let changed = false;
    let serialized = false;
    const actual = runDispatchCheck(
      flags(),
      { cwd: a.cwd, assetsPath: join(a.home, "assets.yaml"), repoRoot: a.work, env: a.env },
      {
        beforeLock: () => {
          if (!changed) {
            changed = true;
            add(a.work);
          }
        },
        onReload: (_attempt, insideLock) => {
          serialized ||= insideLock;
        },
      },
    );
    assert.ok(changed, "the object must appear after the first read");
    add(b.work);
    const expected = b.python(flags());
    if (actual.status === "defer")
      assert.equal(readFileSync(join(a.home, "ledger.jsonl"), "utf8"), before);
    else {
      assert.equal(serialized, false, "object changes must retry outside the lock");
      assert.deepEqual(
        [actual.exitCode, actual.stdout, actual.stderr, added(a.home, before)],
        [expected.status, expected.stdout, expected.stderr, added(b.home, before)],
      );
    }
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

// A local plan reviewed on the call's range appears after the first read: Python would hold, so no
// attempt may write. Python's plan match does not read the project.
const calls = [
  ["a receipt", flags()],
  ["--expected", flags({ "--selection": null, "--expected": "claude:claude-opus-5-5@high" })],
] as const;
for (const [form, args] of calls)
  // `--expected` takes no review lock, so only the first point reaches it.
  for (const point of form === "--expected"
    ? (["beforeLock"] as const)
    : (["beforeLock", "insideLock"] as const))
    for (const repo of ["r", "q"])
      void test(`${form} | ${point} | a local plan of repository ${repo} appears`, () => {
        const base = realpathSync(mkdtempSync(join(tmpdir(), "admit-plan-")));
        try {
          const boxAt = (side: string) => {
            spawnSync("mkdir", [join(base, side)]);
            return sandbox({ name: form, prepare: (at) => void pull(at) }, join(base, side));
          };
          const rows = lines(
            ...["implementation", "review-round"].map((event) => ({
              event,
              repo,
              ref: "plan:work",
              run_id: "later-1",
              ...shasOf(),
              ts: "2026-03-02T11:30:00+00:00",
            })),
          );
          const appear = (home: string): void => appendFileSync(join(home, "ledger.jsonl"), rows);
          const a = boxAt("a");
          const before = readFileSync(join(a.home, "ledger.jsonl"), "utf8");
          let ran = false;
          const out = runDispatchCheck(
            args,
            { cwd: a.cwd, assetsPath: join(a.home, "assets.yaml"), repoRoot: a.work, env: a.env },
            {
              [point]: (attempt: number) => {
                if (attempt !== 0 || ran) return;
                ran = true;
                appear(a.home);
              },
            },
          );
          const c = boxAt("c");
          appear(c.home);
          assert.match(c.python([...args]).stdout, pythonRegex("hold review"));
          assert.ok(ran, "the change did not happen");
          assert.equal(out.status, "defer", JSON.stringify(out));
          assert.equal(readFileSync(join(a.home, "ledger.jsonl"), "utf8"), before + rows);
        } finally {
          rmSync(base, { recursive: true, force: true });
        }
      });
