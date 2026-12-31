// `review-round` reads the target tip natively (Wave 6 RR-2): its answer and ledger rows equal
// Python's, and a case the engine cannot answer leaves the host untouched.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";

import { makeBox, makeRepo, NOW, pinUuid } from "./cra5a-fixtures.process.test.ts";
import { runReviewRoundCommand } from "./review-round-cli.ts";
import { REVIEW_OPTION_CHECKS } from "./round-options.ts";

const SCRIPTS = fileURLToPath(
  new URL("../../../../skills/agent-orchestration/scripts", import.meta.url),
);
// The fixtures' oracle drops stderr, and this comparison includes it.
const ORACLE = `
import sys, uuid
sys.path.insert(0, sys.argv[1])
uuid.uuid4 = lambda: uuid.UUID("00000000-0000-4000-8000-000000000000")
import orch
sys.exit(orch.main(sys.argv[2:]))
`;

function runPython(
  cwd: string,
  args: readonly string[],
  env: Record<string, string>,
  lead: readonly string[] = [],
) {
  const argv = ["-B", "-c", ORACLE, SCRIPTS, ...lead, "review-round", ...args];
  const done = spawnSync("python3", argv, { cwd, env, encoding: "utf8", timeout: 30_000 });
  return { rc: done.status, stdout: done.stdout, stderr: done.stderr };
}

// The engine alone says why cross-PR lineage is off; the fixtures set AO_NO_DAEMON=1.
const NOTICE = "lineage: v1 r1 without cross-PR lineage (AO_NO_DAEMON=1 turns lineage off)\n";

type Repo = ReturnType<typeof makeRepo>;
type Scene = {
  /** Lines added to the policy of the target tip, over `- Repo-name: widget`. */
  readonly policy?: string;
  /** Reshapes the repository after the tip is committed; returns the reviewed range. */
  readonly shape?: (repo: Repo, tip: string) => readonly [base: string, head: string];
  readonly failDiff?: boolean;
  readonly extra?: readonly string[];
};

function commit(repo: Repo, file: string, text: string): string {
  writeFileSync(join(repo.cwd, file), text);
  repo.git("add", file);
  repo.git("commit", "--allow-empty", "-m", file);
  return repo.git("rev-parse", "HEAD");
}

function scene(t: TestContext, { policy = "", shape, failDiff, extra = [] }: Scene) {
  pinUuid(t);
  const repo = makeRepo();
  const tip = commit(repo, "AGENTS.md", `## Orchestration\n- Repo-name: widget\n${policy}`);
  repo.git("update-ref", "refs/remotes/origin/main", tip);
  const [base, head] = shape?.(repo, tip) ?? [tip, commit(repo, "a.txt", "3\n")];
  const box = makeBox();
  if (failDiff === true) {
    const wrapper = join(box.box, "spy-bin", "git");
    const script = readFileSync(wrapper, "utf8");
    writeFileSync(
      wrapper,
      script.replace("exec ", 'case "$*" in *"diff --raw --no-renames"*) exit 1;; esac\nexec '),
    );
  }
  const args = [
    "--ref",
    "item-7",
    "--run-id",
    "run-rev-2",
    "--base",
    base,
    "--head",
    head,
    "--evidence",
    "diff",
    "--result",
    "clean",
    "--repo-dir",
    repo.cwd,
    "--assets",
    box.assets,
    "--now",
    NOW,
    ...extra,
    "--ledger",
  ];
  return { repo, box, args };
}

/** Python's answer and the engine's, each over its own ledger. */
function both(t: TestContext, shaped: Scene) {
  const { repo, box, args } = scene(t, shaped);
  const py = runPython(repo.cwd, [...args, box.pyLedger], box.env);
  const before = readdirSync(dirname(box.tsLedger));
  const argv = [...args, box.tsLedger];
  const ts = runReviewRoundCommand(argv, {
    cwd: repo.cwd,
    env: { ...box.env, AO_ALLOW_PYTHON: "0" },
  });
  return { box, py, ts, before };
}

function handledAlike(t: TestContext, shaped: Scene): string {
  const { box, py, ts } = both(t, shaped);
  assert.ok(ts.status === "handled", JSON.stringify(ts));
  assert.deepEqual([ts.exitCode, ts.stdout, ts.stderr], [py.rc, py.stdout, py.stderr + NOTICE]);
  const rows = readFileSync(box.tsLedger, "utf8").replaceAll(box.tsLedger, box.pyLedger);
  assert.equal(rows, readFileSync(box.pyLedger, "utf8"));
  return py.stdout;
}

function deferredUntouched(t: TestContext, shaped: Scene, reason: string): string {
  const { box, py, ts, before } = both(t, shaped);
  assert.deepEqual(ts, { status: "defer", reason });
  assert.equal(readFileSync(box.tsLedger, "utf8"), "");
  assert.deepEqual(readdirSync(dirname(box.tsLedger)), before, "no lock or store may appear");
  assert.ok(!existsSync(`${box.tsLedger}.lock`));
  return py.stdout;
}

const rules = (value: string) => `- High risk: ${value}\n`;

void test("a valid target policy records the turn as Python does", (t) => {
  const out = handledAlike(t, { policy: '- Review-options: {"max_rounds": 5}\n' });
  assert.ok(!out.includes("warning:"), out);
});

void test("target High risk rules that miss the diff leave the risk alone", (t) => {
  const out = handledAlike(t, { policy: rules("docs/**") });
  assert.ok(!out.includes("risk promoted"), out);
});

void test("a stale target warns but still promotes matching paths", (t) => {
  const out = handledAlike(t, {
    policy: rules("b.txt"),
    shape: (repo, tip) => {
      repo.git("checkout", "-q", "-b", "side", `${tip}~1`);
      const base = commit(repo, "b.txt", "1\n");
      return [base, commit(repo, "b.txt", "2\n")];
    },
  });
  assert.ok(out.includes("warning: target origin/main does not contain the review base"), out);
  assert.ok(out.includes("risk promoted to high"), out);
});

void test("a match against the target alone raises the recorded risk", (t) => {
  const out = handledAlike(t, {
    policy: rules("*.txt"),
    shape: (repo, tip) => {
      commit(repo, "AGENTS.md", "## Orchestration\n- Repo-name: widget\n");
      return [tip, commit(repo, "a.txt", "changed")];
    },
  });
  assert.ok(out.includes("risk promoted to high"), out);
});

void test("already high risk is recorded silently on a match", (t) => {
  const out = handledAlike(t, { policy: rules("a.txt"), extra: ["--risk", "high"] });
  assert.ok(!out.includes("risk promoted"), out);
});

for (const rename of [false, true]) {
  void test(`a source rule matches the old path on ${rename ? "rename" : "deletion"}`, (t) => {
    const out = handledAlike(t, {
      policy: rules("source:a.txt"),
      shape: (repo, tip) => {
        if (rename) repo.git("mv", "a.txt", "b.txt");
        else repo.git("rm", "a.txt");
        repo.git("commit", "-m", "remove old path");
        return [tip, repo.git("rev-parse", "HEAD")];
      },
    });
    assert.ok(out.includes("risk promoted to high"), out);
  });
}

for (const [exclude, explicit, promotes] of [
  ["other/**", "", true],
  ["Jenkinsfile", "", false],
  ["Jenkinsfile", "; Jenkinsfile", true],
] as const) {
  void test(`auto-activating exclusion ${exclude} with explicit rules '${explicit}'`, (t) => {
    const out = handledAlike(t, {
      policy:
        rules("class:auto-activating" + explicit) +
        `- Review-options: {"auto_activating_exclude":["${exclude}"]}\n`,
      shape: (repo, tip) => [tip, commit(repo, "Jenkinsfile", "build")],
    });
    assert.equal(out.includes("risk promoted to high"), promotes, out);
  });
}

void test("an unreadable raw diff warns and records high risk", (t) => {
  const out = handledAlike(t, { policy: rules("other/**"), failDiff: true });
  assert.ok(out.includes("(git cannot read the committed diff); treating risk as high"), out);
});

void test("an invalid target policy uses Python's fallback warning", (t) => {
  const policy = rules("a.txt") + '- Review-options: {"max_rounds": "many"}\n';
  const out = handledAlike(t, { policy });
  assert.ok(!out.includes("risk promoted"), out);
  assert.ok(out.includes("the target policy is invalid, so the checkout policy applies"), out);
});

void test("an unfetched target tip uses Python's warning", (t) => {
  const out = handledAlike(t, {
    policy: rules("a.txt"),
    shape: (repo, tip) => {
      repo.git("update-ref", "-d", "refs/remotes/origin/main");
      return [tip, commit(repo, "a.txt", "3\n")];
    },
  });
  assert.ok(!out.includes("risk promoted"), out);
  assert.ok(out.includes("target origin/main is not fetched"), out);
});

void test("--forge-state defers before any lock or write", (t) => {
  deferredUntouched(t, { extra: ["--forge-state", "forge.json"] }, "forge_state is not ported");
});

void test("a promoted low-risk round recovers the full range with --risk high", (t) => {
  const { box, py, ts } = both(t, {
    policy: rules("b.txt") + '- Review-options: {"post_cap_fix_review":"once","max_rounds":1}\n',
    extra: ["--risk", "low"],
    shape: (repo, tip) => [repo.git("rev-parse", tip + "~1"), commit(repo, "b.txt", "new")],
  });
  assert.ok(ts.status === "handled");
  const out = ts.stdout.replaceAll(box.tsLedger, box.pyLedger);
  assert.deepEqual([ts.exitCode, out, ts.stderr], [py.rc, py.stdout, py.stderr]);
  assert.equal(readFileSync(box.tsLedger, "utf8"), "");
  assert.ok(out.includes("recover the full PR range with"), out);
  assert.ok(out.includes("--risk high"), out);
});

void test("exclusion glob grammar matches the Python policy schema", () => {
  const values = [
    "[a](b)",
    "[foo](bar.md)",
    "a[0-9](x).txt",
    "foo\u0080bar",
    "foo\u009fbar",
    "foo\u200bbar",
    "foo\u202ebar",
    "(a;b)",
    "[a;b]",
    "`a;b`",
    "a;b",
    "a;",
    "a[b;(c;d)]",
    "é/**",
  ];
  const oracle = `
import sys, json
sys.path.insert(0, sys.argv[1])
import orch, orch_policy_schema
print(json.dumps([orch_policy_schema._auto_activating_exclusions(orch, [v]) for v in json.load(sys.stdin)]))
`;
  const { env } = makeBox();
  const py = spawnSync("python3", ["-B", "-c", oracle, SCRIPTS], {
    env,
    input: JSON.stringify(values),
    encoding: "utf8",
    timeout: 30000,
  });
  assert.equal(py.status, 0, py.stderr);
  const check = REVIEW_OPTION_CHECKS.auto_activating_exclude;
  assert.ok(check);
  assert.deepEqual(
    values.map((value) => check([value])),
    JSON.parse(py.stdout),
  );
});

void test("malformed IPv6 review URLs leave parsing to Python", (t) => {
  const { repo, box, args } = scene(t, {});
  args[1] = "https://[::1/pull/7";
  const argv = [...args, box.tsLedger];
  const py = runPython(repo.cwd, argv, box.env);
  assert.notEqual(py.rc, 0);
  const result = runReviewRoundCommand(argv, {
    cwd: repo.cwd,
    env: { ...box.env, AO_ALLOW_PYTHON: "0" },
  });
  assert.equal(result.status, "defer");
  assert.equal(readFileSync(box.tsLedger, "utf8"), "");
});

for (const brief of [false, true]) {
  void test("unknown target option warns on " + (brief ? "brief" : "round"), (t) => {
    const { repo, box, args } = scene(t, {
      policy:
        '- Review-options: {"unknown_future_key":1,"by_harness":{"claude":{"unknown_nested":true}},"aaa":true}\n',
      shape: (r, tip) => [tip, commit(r, "AGENTS.md", "## Orchestration\n- Repo-name: widget\n")],
    });
    const argv = brief
      ? [
          "--brief",
          "--ref",
          "feat-1",
          "--repo-dir",
          repo.cwd,
          "--assets",
          box.assets,
          "--ledger",
          box.tsLedger,
        ]
      : [...args, box.tsLedger];
    const py = runPython(repo.cwd, argv, box.env);
    assert.ok(py.stdout.includes("unknown_future_key"), JSON.stringify(py));
    assert.ok(py.stdout.includes("Review-options.by_harness.claude.unknown_nested"), py.stdout);
    writeFileSync(box.tsLedger, "");
    const result = runReviewRoundCommand(argv, {
      cwd: repo.cwd,
      env: { ...box.env, AO_ALLOW_PYTHON: "0" },
    });
    assert.deepEqual(result, {
      status: "handled",
      exitCode: py.rc,
      stdout: py.stdout,
      stderr: py.stderr + (brief ? "" : NOTICE),
    });
  });
}

for (const lead of [[], ["--harness", "demo"]]) {
  void test("target warnings precede full retry advisory " + lead.join(" "), (t) => {
    const { repo, box, args } = scene(t, { extra: ["--full"] });
    repo.git("update-ref", "-d", "refs/remotes/origin/main");
    args[1] = "#7";
    const argv = [...args, box.tsLedger];
    const py = runPython(repo.cwd, argv, box.env, lead);
    writeFileSync(box.tsLedger, "");
    const result = runReviewRoundCommand(argv, {
      cwd: repo.cwd,
      env: { ...box.env, AO_ALLOW_PYTHON: "0" },
      ...(lead.length === 0 ? {} : { globalHarness: lead[1], harnessArgv: lead }),
    });
    assert.equal(result.status, "handled");
    assert.ok(
      py.stdout.includes("warning:") && py.stdout.includes("advisory: unresolved input"),
      py.stdout,
    );
    assert.equal(result.stdout, py.stdout);
  });
}
