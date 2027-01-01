import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

import { guardDefer } from "../../tooling/parity/write-guard.ts";
import { PROCESS_HANG_TIMEOUT_MS } from "../../tooling/process-timeout.fixture.ts";
import { cleanRef } from "../projection/clean-ref.ts";
import { runDispatchCheck } from "./entry.ts";
import {
  assets,
  flags,
  identity,
  lines,
  paused,
  pull,
  receipt,
  ref,
  round,
  rounds,
  runCases,
  sandbox,
  shasOf,
  type Case,
  type Checkout,
  type Fields,
} from "./verdict-harness.process.test.ts";

const ONCE = '- Review-options: {"post_cap_fix_review": "once"}\n';
const WITH_ONCE = `## Orchestration\n\n- Repo-name: r\n${ONCE}`;

const EMPTY_VERSION = "## Orchestration\n\n- Repo-name: r\n- Skill-version:\n";
const CLEAN = "## Orchestration\n\n- Repo-name: r\n";
/** `pull`, with a head that commits a clean policy over the one of the base. */
function cleanHead(repo: Checkout, policy: string): { base: string; head: string } {
  const { base } = pull(repo, policy);
  repo.commit("AGENTS.md", CLEAN);
  return { base, head: repo.git("rev-parse", "HEAD") };
}
const emptied = (repo: Checkout) => cleanHead(repo, EMPTY_VERSION);

const range = shasOf();
const { base, head } = range;
const onced = shasOf((repo) => pull(repo, WITH_ONCE));
const emptiedShas = shasOf(emptied);
const targetPolicy = (line: string) => (repo: Checkout) => cleanHead(repo, `${CLEAN}- ${line}\n`);
const safeTargets = [
  ["never correction", 'Review-options: {"post_cap_fix_review":"never"}'],
  ["satisfied minimum version", "Skill-version: >=0.0.0"],
  ["unknown field", "Unknown-field: ignored"],
] as const;

const cap = (over: Fields = {}): Fields => ({
  event: "review-cap",
  repo: "r",
  ref: cleanRef(ref),
  decision: "final-review",
  ts: "2026-03-02T10:00:00+00:00",
  base,
  head,
  cycle: "c".repeat(32),
  ref_identity: identity,
  host_id: "h",
  skill_version: "1.0.0",
  idempotency_key: "1".repeat(32),
  ...over,
});
const at = (pinned: { base: string; head: string }): string[] =>
  final({ "--base": pinned.base, "--head": pinned.head });
const ledger = (decision: Fields = cap(), receiptOver: Fields = {}): string =>
  lines(receipt({ ...range, review_families: ["claude"], ...receiptOver }), ...rounds(3), decision);
const final = (over: Record<string, string | null> = {}): string[] => [
  ...flags({ "--base": base, "--head": head, ...over }),
  "--final-review",
];
const fetched = (repo: Checkout): void => {
  pull(repo);
};
const made = (spec: Case): Case => ({ prepare: fetched, ledger: ledger(), args: final(), ...spec });
const held = (name: string, spec: Partial<Case> = {}): Case =>
  made({ name, defers: true, ...spec });

const observed = (withRunFlag: boolean): Case => {
  const args = final({
    "--provider": null,
    "--model": null,
    "--effort": null,
    "--service-tier": null,
    "--harness": "t3",
    "--worker-run": withRunFlag ? "run-1" : null,
  });
  return made({
    name: `final review with observed T3 launch (${withRunFlag ? "explicit" : "inferred"} run)`,
    files: { "ledger.jsonl.gates.json": "{}" },
    args: [...args, "--repo-dir", ".", "--observed", "observed.json"],
    prepare(repo) {
      fetched(repo);
      writeFileSync(
        join(repo.work, "observed.json"),
        JSON.stringify({
          structuredContent: {
            childRunId: withRunFlag ? "run-1" : "observed-run",
            childThreadId: "observed-worker",
            ...(!withRunFlag ? { executedModel: "claude-opus-5-5" } : {}),
            modelSelection: {
              providerInstanceId: "claude",
              model: withRunFlag ? "claude-opus-5-5" : undefined,
              options: [
                { id: "effort", value: "high" },
                { id: "fastMode", value: false },
              ],
            },
          },
        }),
      );
    },
  });
};

const directFinal = {
  ...observed(false),
  name: "observed final without selection",
  ledger: lines(...rounds(3), cap()),
  args: [
    ...(observed(false).args ?? []).filter((value) => !["--selection", "sel-1"].includes(value)),
    "--expected",
    "claude:claude-opus-5-5@high",
    "--role",
    "reviewer",
  ],
};

function advance({ git }: Checkout, fork: string): string {
  const moved = git("commit-tree", `${fork}^{tree}`, "-p", fork, "-m", "advance");
  git("update-ref", "refs/remotes/origin/main", moved);
  return moved;
}
const forked = shasOf((repo) => {
  const pulled = pull(repo);
  return { base: advance(repo, pulled.base), head: pulled.head };
});

const urlRef = "https://github.com/o/r/pull/12";
const urlIdentity = { ...identity, proof: { fetch: "github.com/o/r", route: "pull" } };
const urlRows = () =>
  lines(
    receipt({
      ...range,
      ref: cleanRef(urlRef),
      ref_identity: urlIdentity,
      review_families: ["claude"],
    }),
    ...rounds(3).map((row) => ({ ...row, ref: cleanRef(urlRef), ref_identity: urlIdentity })),
    cap({ ref: cleanRef(urlRef), ref_identity: urlIdentity }),
  );

const adapterIdentity = { ...identity, proof: { adapter: "github", target: ref } };
const aliasAssets = assets.replace(
  "never",
  "never\n  ledger:\n    repo_aliases: {retired: old, old: r}",
);
const foreignCap = cap({
  repo: "other",
  ref: "github.com-other-project#12",
  ref_identity: {
    ...identity,
    repo_path: "other/project",
    proof: { fetch: "github.com/other/project" },
  },
  head: "3".repeat(40),
  base: "4".repeat(40),
  decision: "close-and-redesign",
});
const withForeignCap = (foreign: Fields): string =>
  lines(receipt(range), ...rounds(3), cap(), foreign);

const rejectedUrls = [
  "https://GitHub.com/o/r/pull/12",
  "https://github.com/O/r/pull/12",
  `${urlRef}?x=1`,
  `${urlRef}#x`,
  `${urlRef}/`,
  `${urlRef} `,
  "https://github.com/o/r/issues/12",
  "https://github.com/o/r/pull/012",
  "https://github.com/o/r.git/pull/12",
  "https://github.com/o/../pull/12",
];

const cases: Case[] = [
  made({
    name: "legacy cap with a full forge ref",
    ledger: ledger(cap({ ref, ref_identity: undefined })),
  }),
  made({
    name: "same cap proven by the forge adapter under a repository alias chain",
    ledger: ledger(cap({ repo: "retired", ref_identity: adapterIdentity })),
    files: { "assets.yaml": aliasAssets },
  }),
  made({ name: "another PR with the same number has a cap", ledger: withForeignCap(foreignCap) }),
  {
    name: "ordinary dispatch ignores another PR's cap under the same number",
    ledger: lines(receipt({ role: "implementer" }), foreignCap),
  },
  {
    name: "ordinary dispatch counts adapter-proven rounds under a repository alias chain",
    ledger: lines(
      receipt(),
      ...rounds(3).map((row) => ({ ...row, repo: "retired", ref_identity: adapterIdentity })),
    ),
    files: { "assets.yaml": aliasAssets },
    oracleExitCode: 3,
  },
  {
    name: "ordinary dispatch counts legacy rounds with the full forge ref",
    ledger: lines(receipt(), ...rounds(3).map((row) => ({ ...row, ref, ref_identity: undefined }))),
    oracleExitCode: 3,
  },
  held("ambiguous foreign cap label", {
    ledger: withForeignCap({ ...foreignCap, ref: "#12" }),
    strictState: true,
  }),
  held("foreign cap tied to a commit in the checkout", {
    ledger: withForeignCap({ ...foreignCap, head }),
    strictState: true,
  }),
  held("foreign cap project is a configured alias of the current project", {
    ledger: withForeignCap(foreignCap),
    files: {
      "assets.yaml": assets.replace("never", "never\n  ledger:\n    repo_aliases: {other: r}"),
    },
    strictState: true,
  }),
  held("unverified legacy cap label", {
    ledger: ledger(cap({ ref: "PR-12", ref_identity: undefined })),
    strictState: true,
  }),
  made({ name: "canonical PR URL", args: final({ "--ref": urlRef }), ledger: urlRows() }),
  ...rejectedUrls.map((value) =>
    held(`unmodeled URL ${value}`, {
      args: final({ "--ref": value }),
      ledger: lines(receipt({ ...range, ref: cleanRef(value), ref_identity: urlIdentity })),
    }),
  ),
  ...safeTargets.map(([name, line]) => {
    const prepare = targetPolicy(line);
    const pinned = shasOf(prepare);
    return made({
      name: `target ${name}`,
      prepare,
      ledger: ledger(cap(pinned), pinned),
      args: at(pinned),
    });
  }),
  ...[
    ["future minimum version", "Skill-version: >=999999999.0.0"],
    ["unknown post_cap_fix_review key", "post_cap_fix_review: never"],
    ["invalid correction option", 'Review-options: {"post_cap_fix_review":"invalid"}'],
    [
      "duplicate correction option",
      'Review-options: {"post_cap_fix_review":"never"}\n- Review-options: {}',
    ],
  ].map(([name, line]) => {
    const prepare = targetPolicy(line ?? "");
    const pinned = shasOf(prepare);
    return held(`target ${name}`, {
      prepare,
      ledger: ledger(cap(pinned), pinned),
      args: at(pinned),
      refused: name !== "duplicate correction option",
    });
  }),
  observed(true),
  observed(false),
  directFinal,
  {
    ...directFinal,
    name: "base Python rewrites without selection",
    ledger: lines(...rounds(3), cap(forked)),
    args: directFinal.args.map(
      (value) => ({ [base]: forked.base, [head]: forked.head })[value] ?? value,
    ),
    prepare(repo: Checkout) {
      directFinal.prepare?.(repo);
      advance(repo, base);
    },
    defers: true,
    refused: true,
  },
  {
    ...directFinal,
    name: "already claimed without selection",
    ledger: lines(...rounds(3), cap({ worker_run: "other", selection: null, exact_run: true })),
    defers: true,
    refused: true,
  },
  {
    ...directFinal,
    name: "paused final without selection",
    files: paused("item A", "#12"),
    defers: true,
    refused: true,
  },
  {
    ...directFinal,
    name: "missing final decision without selection",
    ledger: "",
    defers: true,
    refused: true,
  },
  made({ name: "a final review" }),
  made({ name: "with its repository", args: [...final(), "--repo-dir", "."] }),
  made({
    name: "from a directory of the checkout",
    args: [...final(), "--repo-dir", ".."],
    cwd: "sub",
  }),
  made({ name: "from outside the checkout", args: [...final(), "--repo-dir", "work"], cwd: ".." }),
  made({ name: "a named harness", args: [...final(), "--harness", "codex"] }),
  made({ name: "a turn not given", args: final({ "--worker-run": null }) }),
  made({ name: "a decision without a cycle", ledger: ledger(cap({ cycle: undefined })) }),
  made({
    name: "another repository's round under the number",
    ledger: lines(
      receipt(range),
      ...rounds(3),
      round({ repo: "s", ref: "PR-12", ref_identity: undefined }),
      cap(),
    ),
  }),
  made({
    name: "a foreign name declared only on an unrelated branch",
    ledger: lines(
      receipt(range),
      ...rounds(3),
      round({ repo: "s", ref: "PR-12", ref_identity: undefined }),
      cap(),
    ),
    prepare(repo) {
      fetched(repo);
      const current = repo.git("branch", "--show-current");
      repo.git("checkout", "-b", "unrelated");
      repo.commit("AGENTS.md", "## Orchestration\n\n- Repo-name: s\n");
      repo.git("checkout", current);
    },
  }),
  made({ name: "a never preference", files: { "assets.yaml": preferred("never") } }),
  held("an empty preference", { files: { "assets.yaml": preferred("null") } }),
  made({ name: "the once preference", files: { "assets.yaml": preferred("once") } }),
  held("a once policy not committed", {
    policy: 'Review-options: {"post_cap_fix_review": "once"}',
  }),
  made({
    name: "a once policy of the target",
    prepare: (repo) => void pull(repo, WITH_ONCE),
    ledger: ledger(cap(onced), onced),
    args: at(onced),
  }),
  made({
    name: "a once target with a clean checkout",
    prepare(repo) {
      pull(repo, WITH_ONCE);
      writeFileSync(join(repo.work, "AGENTS.md"), "## Orchestration\n\n- Repo-name: r\n");
    },
    ledger: ledger(cap(onced), onced),
    args: at(onced),
  }),
  held("an empty skill version of the target", {
    prepare: (repo) => void emptied(repo),
    ledger: ledger(cap(emptiedShas), emptiedShas),
    args: at(emptiedShas),
    refused: true,
  }),
  made({
    name: "a once policy of an old commit",
    prepare: (repo) => {
      repo.commit("AGENTS.md", WITH_ONCE);
      repo.commit("AGENTS.md", "## Orchestration\n\n- Repo-name: r\n");
      fetched(repo);
    },
  }),
  held("no default branch", { prepare: ({ commit }) => commit("note.txt", "x") }),
  held("no decision", { ledger: lines(receipt(range), ...rounds(3)), refused: true }),
  held("a close decision", {
    ledger: ledger(cap({ decision: "close-and-redesign" })),
    refused: true,
  }),
  held("a correction cycle", { ledger: ledger(cap({ cap_v1: 1 })), refused: true }),
  held("another pinned range", { ledger: ledger(cap({ head: "d".repeat(40) })), refused: true }),
  made({ name: "a bound slot", ledger: ledger(cap({ worker_run: "run-9" })), oracleExitCode: 3 }),
  made({ name: "another receipt range", ledger: ledger(cap(), { head: "d".repeat(40) }) }),
  held("a receipt without range", { ledger: lines(receipt(), ...rounds(3), cap()) }),
  held("a round that used it", {
    ledger: lines(receipt(range), round({ ref: cleanRef(ref), cap_decision: "land" }), cap()),
  }),
  made({
    name: "a turn a round used",
    args: final({ "--worker-run": "run-00" }),
    oracleExitCode: 3,
  }),
  held("a short SHA", { args: final({ "--head": head.slice(0, 12) }) }),
  held("no final flag", { args: flags({ "--base": base, "--head": head }) }),
  held("a directory inside the checkout", { args: [...final(), "--repo-dir", "sub"], cwd: "." }),
  held("a directory that is not there", { args: [...final(), "--repo-dir", "gone"] }),
  held("an observation file", { args: [...final(), "--observed", "seen.json"] }),
];

function preferred(value: string): string {
  return `version: 1
preferences:
  pay_per_use: never
  approved_emergency: [codex:*]
  review:
    post_cap_fix_review: ${value}
providers:
  - id: claude
    models: [claude-opus-5-5]
`;
}

void test("dispatch-check final review against orch.py", () => runCases(cases));

for (const target of ["refs/heads/master", "refs/remotes/origin/\u0085"])
  void test(`a default symref ${JSON.stringify(target)} defers to the remote policy`, () => {
    const dir = mkdtempSync("/tmp/dispatch-remote-");
    try {
      const redirect = "## Orchestration\n\n- Repo-name: r\n";
      const pinned = shasOf((repo) => pull(repo, redirect));
      const remote = join(dir, "remote.git");
      const transport = join(dir, "ssh.sh");
      writeFileSync(transport, `#!/bin/sh\nexec git-upload-pack '${remote}'\n`);
      const spec: Case = {
        name: "foreign symref",
        ledger: ledger(cap(pinned), pinned),
        remote: "git@github.com:o/r.git",
        env: { GIT_SSH_COMMAND: `sh ${transport}`, GIT_SSH_VARIANT: "ssh" },
        prepare: (repo) => {
          pull(repo, redirect);
          const writer = join(dir, "writer");
          repo.git("init", "--bare", remote);
          repo.git("clone", repo.work, writer);
          repo.git("-C", writer, "reset", "--hard", pinned.base);
          writeFileSync(join(writer, "AGENTS.md"), redirect + ONCE);
          repo.git("-C", writer, "add", "AGENTS.md");
          repo.git("-C", writer, "commit", "-qm", "remote policy");
          repo.git("-C", writer, "push", remote, "HEAD:refs/heads/master");
          repo.git("-C", remote, "symbolic-ref", "HEAD", "refs/heads/master");
          repo.git("fetch", remote, "HEAD");
          repo.git("symbolic-ref", "refs/remotes/origin/HEAD", target);
        },
      };
      mkdirSync(join(dir, "box"));
      const box = sandbox(spec, join(dir, "box"));
      const args = final({ "--base": pinned.base, "--head": pinned.head });
      const before = readFileSync(join(box.home, "ledger.jsonl"));
      const expected = box.python(args);
      assert.equal(expected.status, 3, expected.stdout + expected.stderr);
      assert.deepEqual(
        Buffer.from(expected.stdout),
        Buffer.from(
          `action: run git -C ${box.work} fetch --all, repair target Review-options and rerun ` +
            `orch.py land-check --repo ${box.work} --repo-name r --ref '${ref}' --risk high --head ${pinned.head}\n`,
        ),
      );
      assert.equal(expected.stderr, "");
      assert.deepEqual(readFileSync(join(box.home, "ledger.jsonl")), before);
      const state = box.state();
      const result = guardDefer(["dispatch-check", ...args], () =>
        runDispatchCheck(args, {
          cwd: box.cwd,
          repoRoot: box.work,
          assetsPath: box.env.AGENT_ORCHESTRATION_ASSETS,
          env: box.env,
        }),
      );
      assert.equal(result.status, "defer", JSON.stringify(result));
      assert.deepEqual(Object.keys(result).sort(), ["reason", "status"]);
      assert.deepEqual(readFileSync(join(box.home, "ledger.jsonl")), before);
      assert.deepEqual(box.state(), state);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

await test("canonical PR URL matches Python through the CLI process", () => {
  const dir = mkdtempSync("/tmp/dispatch-url-process-");
  try {
    const spec = made({ name: "URL process", args: final({ "--ref": urlRef }), ledger: urlRows() });
    const boxes = ["engine", "python"].map((name) => {
      const root = join(dir, name);
      mkdirSync(root);
      return sandbox(spec, root);
    });
    const [engine, oracle] = boxes;
    assert.ok(engine && oracle);
    const args = spec.args ?? [];
    const actual = spawnSync(
      process.execPath,
      [new URL("../cli.ts", import.meta.url).pathname, "dispatch-check", ...args],
      {
        cwd: engine.cwd,
        env: { ...engine.env, AO_ENGINE: "ts" },
        encoding: "utf8",
        timeout: PROCESS_HANG_TIMEOUT_MS,
      },
    );
    const expected = oracle.python(args);
    assert.equal(actual.status, expected.status);
    assert.equal(actual.stdout, expected.stdout);
    assert.equal(actual.stderr, expected.stderr);
    assert.deepEqual(engine.state(), oracle.state());
    const rows = readFileSync(join(engine.home, "ledger.jsonl"), "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as Fields);
    const last = rows.findLast((row) => row.event === "dispatch-check");
    assert.ok(last);
    assert.equal(last.ref, cleanRef(urlRef));
    assert.deepEqual(last.ref_identity, urlIdentity);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

await test("unmodeled URL processes match Python after deferring", () => {
  for (const value of rejectedUrls) {
    const dir = mkdtempSync("/tmp/dispatch-url-defer-");
    try {
      const spec = made({
        name: "URL fallback",
        args: final({ "--ref": value }),
        ledger: lines(receipt({ ...range, ref: cleanRef(value), ref_identity: urlIdentity })),
      });
      const boxes = ["engine", "python"].map((name) => {
        const root = join(dir, name);
        mkdirSync(root);
        return sandbox(spec, root);
      });
      const [engine, oracle] = boxes;
      assert.ok(engine && oracle);
      const args = spec.args ?? [];
      const actual = spawnSync(
        process.execPath,
        [new URL("../cli.ts", import.meta.url).pathname, "dispatch-check", ...args],
        {
          cwd: engine.cwd,
          env: { ...engine.env, AO_ENGINE: "ts" },
          encoding: "utf8",
          timeout: PROCESS_HANG_TIMEOUT_MS,
        },
      );
      const expected = oracle.python(args);
      assert.equal(actual.status, expected.status, value);
      assert.equal(actual.stdout, expected.stdout, value);
      assert.equal(actual.stderr, expected.stderr, value);
      assert.deepEqual(engine.state(), oracle.state(), value);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

await test("a competing final claim invalidates an unselected dispatch before it writes", () => {
  const dir = mkdtempSync("/tmp/dispatch-final-race-");
  try {
    const box = sandbox(directFinal, dir);
    const args = directFinal.args;
    let after;
    const result = runDispatchCheck(
      args,
      {
        cwd: box.cwd,
        repoRoot: box.work,
        assetsPath: box.env.AGENT_ORCHESTRATION_ASSETS,
        env: box.env,
      },
      {
        beforeLock() {
          const { status, stdout, stderr } = box.python(args);
          assert.deepEqual(
            { status, stdout, stderr },
            {
              status: 0,
              stdout: "dispatch-check: ok\naction: none; dispatch verified\n",
              stderr: "",
            },
          );
          after = box.state();
        },
      },
    );
    assert.equal(result.status, "defer");
    assert.deepEqual(box.state(), after);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
