import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join, relative } from "node:path";
import test from "node:test";

import { nodeLocks } from "../commands/landing/forge/node-locks.ts";
import { reviewsLockPath } from "../commands/landing/forge/state-files.ts";
import { pythonRegex } from "../parity/regex.ts";
import { cleanRef } from "../projection/clean-ref.ts";
import { runDispatchCheck } from "./entry.ts";

const pause = (milliseconds: number): void =>
  void Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, milliseconds);

const root = new URL("../../../", import.meta.url).pathname;
const orch = join(root, "skills/agent-orchestration/scripts/orch.py");
const NOW = "2026-03-02T12:00:00+00:00";
const ref = "github.com/o/r#12";
const rung = "claude:claude-opus-5-5@high";
const identity = {
  version: 1,
  authority: "github.com",
  repo_path: "o/r",
  kind: "pr",
  item_id: "12",
  proof: { fetch: "github.com/o/r" },
};

type Fields = Record<string, unknown>;
const receipt = (over: Fields = {}): Fields => ({
  event: "select-receipt",
  ts: "2026-03-02T11:00:00+00:00",
  repo: "r",
  ref: cleanRef(ref),
  run_id: "sel-1",
  role: "reviewer",
  complexity: "standard",
  risk: "low",
  rubric: null,
  rung,
  service_tier: "default",
  candidates: [rung],
  provider_instance: "claude",
  score_breakdown: { [rung]: { capability: 2.0, measured_cost: [1, 2.5] } },
  provisional: false,
  ref_identity: identity,
  task_shape: "x",
  quota_reason_mask: 0,
  host_id: "h",
  skill_version: "1.0.0",
  idempotency_key: "0".repeat(32),
  ...over,
});
const KEY = pythonRegex(String.raw`"idempotency_key":"[0-9a-f]{32}"`, "gu");
const lines = (...rows: Fields[]): string => rows.map((row) => JSON.stringify(row) + "\n").join("");
const round = (over: Fields = {}): Fields => ({
  event: "review-round",
  ts: "2026-03-01T11:00:00+00:00",
  repo: "r",
  ref,
  run_id: "run-0",
  ref_identity: identity,
  ...over,
});
/** `count` finished reviewer rounds of the pull request, as rows the engine models. */
const rounds = (count: number): Fields[] =>
  Array.from({ length: count }, (_, at) =>
    round({ ref: cleanRef(ref), run_id: `run-${at}0`, round: at + 1, outcome: "findings" }),
  );
/** A plan of repository o/r with one row, and a pause under `key`. */
const paused = (key: string, cell = "#1"): Record<string, string> => ({
  "plans/p.md": `# P

## Current state
<!-- orch:paused ${JSON.stringify({ [key]: "wait" })} -->

[repository](https://github.com/o/r)

### Items

| ID | PR/issue | State | Needs owner |
| --- | --- | --- | --- |
| A | ${cell} | pendiente | no |
`,
});
const assets = `version: 1
preferences:
  pay_per_use: never
  approved_emergency: [codex:*]
providers:
  - id: claude
    models: [claude-opus-5-5]
`;
const flags = (over: Record<string, string | null> = {}): string[] =>
  Object.entries<string | null>({
    "--ref": ref,
    "--selection": "sel-1",
    "--now": NOW,
    "--worker-run": "run-1",
    "--provider": "claude",
    "--model": "claude-opus-5-5",
    "--effort": "high",
    "--service-tier": "default",
    ...over,
  }).flatMap(([name, value]) => (value === null ? [] : [name, value]));

type Case = {
  name: string;
  args?: string[];
  ledger?: string;
  files?: Record<string, string>;
  remote?: string;
  defers?: boolean;
  /** orch.py, run on the same sandbox, does not pass the call either. */
  refused?: boolean;
  env?: Record<string, string>;
  /** A further line of the repository policy. */
  policy?: string;
  /** Runs Python first, so that the sandbox holds what it wrote. */
  before?: string[];
  /** A reviewer round with findings that orch.py itself records first. */
  recorded?: boolean;
  /** Replaces the ledger Python wrote. */
  rewrite?: string;
};

const emergency = (name: string, grant: string, defers: boolean): Case => {
  const fable = "claude:claude-fable-5-2@high";
  const over = {
    rung: fable,
    candidates: [fable],
    score_breakdown: { [fable]: { capability: 2.0 } },
  };
  return {
    name,
    defers,
    args: flags({ "--model": "claude-fable-5-2" }),
    ledger: lines(receipt(over)),
    files: {
      "assets.yaml": assets
        .replace("[codex:*]", `[${grant}]`)
        .replace("[claude-opus-5-5]", "[claude-opus-5-5, claude-fable-5-2]"),
    },
  };
};
const held = flags({ "--effort": "low" });
const cases: Case[] = [
  { name: "plain verdict" },
  ...[
    ["an emergency model granted", "claude-fable-5-2", false],
    [
      "an emergency model granted for the task",
      "{target: claude-fable-5-2, when: {risk: [low]}}",
      false,
    ],
    [
      "an emergency grant for another task",
      "{target: claude-fable-5-2, when: {risk: [high]}}",
      true,
    ],
    [
      "an emergency grant with an end and a task",
      "{target: claude-fable-5-2, when: {risk: [low]}, until: 2026-01-01}",
      true,
    ],
    ["an emergency grant with an end", "{target: claude-fable-5-2, until: 2027-01-01}", true],
    ["an emergency model without a grant", "codex:*", true],
  ].map(([name, grant, defers]) => emergency(name as string, grant as string, defers as boolean)),
  {
    name: "repository aliases",
    files: {
      "assets.yaml": assets.replace("never", "never\n  ledger:\n    repo_aliases:\n      old: r"),
    },
  },
  {
    name: "aliased receipt repository",
    files: {
      "assets.yaml": assets.replace("never", "never\n  ledger:\n    repo_aliases:\n      r: s"),
    },
    defers: true,
  },
  { name: "executed model", args: flags({ "--executed-model": "claude-opus-5-5-20260101" }) },
  { name: "explicit harness", args: flags({ "--harness": "codex" }) },
  {
    name: "rows of another number",
    ledger: lines(receipt(), round({ ref: "github.com/o/r#120", ref_identity: null })),
  },
  { name: "a held dispatch", before: held, defers: true },
  { name: "a hold without its row", before: held, rewrite: lines(receipt()), defers: true },
  { name: "invalid gate index", files: { "ledger.jsonl.gates.json": "[]" }, defers: true },
  { name: "a ref outside github.com", args: flags({ "--ref": "o/r#12" }), defers: true },
  { name: "another repository", ledger: lines(receipt({ repo: "s" })), defers: true },
  { name: "unreadable rung tier", ledger: lines(receipt({ service_tier: "fast" })), defers: true },
  { name: "bound receipt", before: flags(), defers: true },
  { name: "implementer", ledger: lines(receipt({ role: "implementer" })), defers: true },
  { name: "range receipt", ledger: lines(receipt({ base: "a", head: "b" })), defers: true },
  { name: "shorthand receipt", ledger: lines(receipt({ exact_shorthand: true })), defers: true },
  { name: "another role", args: flags({ "--role": "implementer" }), defers: true },
  { name: "another ref", args: flags({ "--ref": "github.com/o/r#13" }), defers: true },
  { name: "receipt ref differs", ledger: lines(receipt({ ref: "x" })), defers: true },
  {
    name: "receipt identity differs",
    ledger: lines(receipt({ ref_identity: { ...identity, item_id: "13" } })),
    defers: true,
  },
  { name: "other remote", remote: "https://github.com/o/other.git", defers: true },
  { name: "no worker run", args: flags({ "--worker-run": null }), defers: true },
  { name: "no provider", args: flags({ "--provider": null }), defers: true },
  { name: "other provider", args: flags({ "--provider": "codex" }), defers: true },
  { name: "other model", args: flags({ "--model": "claude-sonnet-5-5" }), defers: true },
  { name: "other executed", args: flags({ "--executed-model": "nothing" }), defers: true },
  { name: "other effort", args: flags({ "--effort": "low" }), defers: true },
  { name: "fast tier", args: flags({ "--service-tier": "fast" }), defers: true },
  { name: "unknown model", args: flags({ "--model": "unknown" }), defers: true },
  {
    name: "avoided model",
    files: {
      "assets.yaml": assets.replace("never", "never\n  models:\n    avoid: [claude-opus-5-5]"),
    },
    defers: true,
  },
  {
    name: "verification off",
    files: { "assets.yaml": assets.replace("never", "never\n  dispatch:\n    verify: off") },
    defers: true,
  },
  {
    name: "metered pool",
    files: { "assets.yaml": assets + "    pay_per_use: true\n" },
    defers: true,
  },
  { name: "a round of this pull request", ledger: lines(receipt(), ...rounds(1)) },
  { name: "two rounds under the recorded ref", ledger: lines(receipt(), ...rounds(2)) },
  {
    name: "rounds at the cap",
    ledger: lines(receipt(), ...rounds(3)),
    defers: true,
    refused: true,
  },
  {
    name: "a lower cap of the repository",
    policy: 'Review-options: {"max_rounds": 1}',
    ledger: lines(receipt(), ...rounds(1)),
    defers: true,
    refused: true,
  },
  {
    name: "a higher cap of the assets",
    ledger: lines(receipt(), ...rounds(3)),
    files: { "assets.yaml": assets.replace("never", "never\n  review:\n    max_rounds: 5") },
  },
  {
    name: "a cap decision",
    ledger: lines(receipt(), ...rounds(1), round({ ref: cleanRef(ref), event: "review-cap" })),
    defers: true,
  },
  { name: "a round orch.py recorded, with its gate row", recorded: true },
  {
    name: "rounds under two spellings",
    ledger: lines(receipt(), ...rounds(1), round()),
    defers: true,
  },
  {
    name: "a short form of the number",
    ledger: lines(receipt(), round({ ref: "PR-12" })),
    defers: true,
  },
  {
    name: "a round without an identity",
    ledger: lines(receipt(), round({ ref: "PR-12", ref_identity: null })),
    defers: true,
  },
  ...(
    [
      ["an observed file", flags().concat("--observed", "seen.json")],
      ["an observed file, joined", flags().concat("--observed=seen.json")],
    ] as const
  ).map(([name, args]) => ({
    name,
    args,
    files: { "seen.json": "{}" },
    defers: true,
    refused: true,
  })),
  { name: "a resumed check", args: flags().concat("--resumed"), defers: true },
  ...["5", "[a]", "{foo: bar}"].map((value) => ({
    name: `repository transfers ${value}`,
    files: {
      "assets.yaml": assets.replace("never", `never\n  review:\n    repo_transfers: ${value}`),
    },
    defers: true,
    refused: true,
  })),
  {
    name: "a renamed repository's row",
    ledger: lines(receipt(), {
      ...round({
        ref: cleanRef(ref),
        ref_identity: { ...identity, repo_path: "o/old", proof: { fetch: "github.com/o/old" } },
      }),
      event: "implementation",
    }),
    defers: true,
    refused: true,
  },
  {
    name: "another ref carrying the identity",
    ledger: lines(receipt(), { ...round({ ref: "#45" }), event: "implementation" }),
    defers: true,
    refused: true,
  },
  {
    name: "an earlier row of the same pull request",
    ledger: lines({ ...round({ ref: cleanRef(ref) }), event: "implementation" }, receipt()),
  },
  {
    name: "an earlier row under the raw ref",
    ledger: lines({ ...round(), event: "implementation" }, receipt()),
  },
  {
    name: "a bad line before",
    ledger: `{"event": \n${lines(receipt())}`,
    defers: true,
    refused: true,
  },
  {
    name: "a bad line after",
    ledger: `${lines(receipt())}not json\n`,
    defers: true,
    refused: true,
  },
  {
    name: "a truncated line",
    ledger: `${lines(receipt())}{"event":"implementation","ref":"x`,
    defers: true,
    refused: true,
  },
  { name: "an array line", ledger: `${lines(receipt())}["a"]\n`, defers: true, refused: true },
  ...["work", "o/r", "R", "zz"].map((repo) => ({
    name: `the same pull request under repository ${repo}`,
    ledger: lines(receipt(), {
      ...round({ ref: cleanRef(ref), repo }),
      event: "implementation",
    }),
    defers: true,
    refused: true,
  })),
  ...(
    [
      [
        "another identity",
        { ref_identity: { ...identity, repo_path: "o/old", proof: { fetch: "github.com/o/old" } } },
      ],
      ["another ref", { ref: "#45" }],
      ["another repository", { repo: "zz" }],
    ] as const
  ).map(([name, over]) => ({
    name: `an older receipt with ${name}`,
    ledger: lines(receipt({ run_id: "sel-0", ...over }), receipt()),
    defers: true,
    refused: true,
  })),
  {
    name: "an older receipt of the same pull request",
    ledger: lines(receipt({ run_id: "sel-0" }), receipt()),
  },
  { name: "a line that is no row", ledger: `${lines(receipt())}5\n`, defers: true },
  ...["  codex ", "co\ndex", ""].map((name) => ({
    name: `harness flag ${JSON.stringify(name)}`,
    args: flags({ "--harness": name }),
    defers: true,
  })),
  {
    name: "a tab in the harness variable",
    env: { AGENT_ORCHESTRATION_HARNESS: "co\tdex" },
    defers: true,
  },
  { name: "a plain harness variable", env: { AGENT_ORCHESTRATION_HARNESS: "codex" } },
  {
    name: "another time zone without --now",
    args: flags({ "--now": null }),
    env: { TZ: "Pacific/Chatham" },
    ledger: lines(receipt({ ts: `${new Date().toISOString().slice(0, 19)}+00:00` })),
    defers: true,
  },
  { name: "a plan pausing another pull request", files: paused("ref o/r#13", "#13") },
  { name: "another row lists it", files: paused("ref o/r#13", "#12") },
  { name: "a plan pausing another bare number", files: paused("ref #13", "#13") },
  {
    name: "a plan pausing this bare number",
    files: paused("ref #12"),
    defers: true,
    refused: true,
  },
  {
    name: "a plan pausing a row linked by a bare number",
    files: paused("ref #14", "#12, #14"),
    defers: true,
    refused: true,
  },
  {
    name: "a paused plan notes its number",
    files: { "plans/p.md": `${paused("ref o/r#13", "#13")["plans/p.md"]}\nSee #12.\n` },
  },
  {
    name: "a pause reason notes its number",
    files: {
      "plans/p.md":
        paused("ref o/r#14", "#13")["plans/p.md"]?.replace('"wait"', '"after #12, #14"') ?? "",
    },
  },
  {
    name: "a record and a note share a line",
    files: { "plans/p.md": `${paused("ref o/r#14")["plans/p.md"]}\n#12 follows #14.\n` },
    defers: true,
  },
  {
    name: "a linked row by URL",
    files: paused(
      "ref o/r#14",
      "[x](https://github.com/o/r/pull/12) https://github.com/o/r/pull/14",
    ),
    defers: true,
    refused: true,
  },
  {
    name: "a plan pausing this pull request",
    files: paused("ref o/r#12"),
    defers: true,
    refused: true,
  },
  { name: "a plan pausing its row", files: paused("item A", "#12"), defers: true, refused: true },
  {
    name: "a plan pausing a linked row",
    files: paused("ref o/r#14", "#12, #14"),
    defers: true,
    refused: true,
  },
  { name: "a paused plan naming it", files: paused("plan", "o/r#12"), defers: true, refused: true },
  {
    name: "a pause on a URL with a fragment",
    files: paused("ref https://github.com/o/r/pull/14#discussion_r1", "#12, #14"),
    defers: true,
    refused: true,
  },
  {
    name: "a pause on an item ID",
    files: {
      "plans/p.md": paused("ref i-0a1b", "#12")["plans/p.md"]?.replace("| A |", "| i-0a1b |") ?? "",
    },
    defers: true,
    refused: true,
  },
  {
    name: "a URL with a tab inside its number",
    files: paused("plan", "https://user@github.com/o/r/pull/1\t2"),
    defers: true,
    refused: true,
  },
  {
    name: "a link that joins digits",
    files: paused("plan", "[x](https://github.com/o/r/pull/1)2"),
    defers: true,
    refused: true,
  },
  {
    name: "a row after a carriage return on the marker line",
    files: {
      "plans/p.md":
        paused("ref o/r#14", "#13")["plans/p.md"]?.replace(" -->\n", " -->\r#12 follows #14.\n") ??
        "",
    },
    defers: true,
  },
  {
    name: "a paused plan with child threads",
    files: { ...paused("ref o/r#13", "#13"), "plans/p.threads.json": "{}" },
    defers: true,
  },
];

function sandbox(spec: Case, base: string) {
  const home = join(base, "home");
  const work = join(base, "work");
  const files = { "assets.yaml": assets, "ledger.jsonl": spec.ledger ?? lines(receipt()) };
  for (const [name, text] of Object.entries({ ...files, ...spec.files })) {
    mkdirSync(join(home, name, ".."), { recursive: true });
    writeFileSync(join(home, name), text);
  }
  mkdirSync(work);
  const env = {
    PATH: process.env.PATH,
    HOME: home,
    AGENT_ORCHESTRATION_ASSETS: join(home, "assets.yaml"),
    AO_HOST_ID: "host",
    T3CODE_THREAD_ID: "t",
    LANG: "C.UTF-8",
    PYTHONDONTWRITEBYTECODE: "1",
    ...spec.env,
  };
  const git = (...args: string[]) => assert.equal(spawnSync("git", args, { env }).status, 0);
  git("init", "-q", work);
  git("-C", work, "remote", "add", "origin", spec.remote ?? "https://github.com/o/r.git");
  const policy = spec.policy === undefined ? "" : `- ${spec.policy}\n`;
  writeFileSync(join(work, "AGENTS.md"), `## Orchestration\n\n- Repo-name: r\n${policy}`);
  const python = (args: string[]) =>
    spawnSync("python3", [orch, "dispatch-check", ...args], {
      cwd: work,
      encoding: "utf8",
      input: "",
      timeout: 60_000,
      env,
    });
  const review = () => {
    const found = ["--result", "findings", "--finding-class", "other", "--now", NOW];
    const call = [orch, "review-round", "--ref", ref, "--run-id", "run-0", ...found];
    spawnSync("python3", call, { cwd: work, env, timeout: 60_000 });
    assert.ok(readFileSync(join(home, "ledger.jsonl"), "utf8").includes('"event":"gate"'));
  };
  /** Every file under the home and the checkout, without the writers' random keys and Python's
   * derived caches, which the engine neither reads nor writes. */
  const state = () =>
    Object.fromEntries(
      [home, work].flatMap((folder) =>
        readdirSync(folder, { recursive: true, withFileTypes: true })
          .filter((entry) => entry.isFile())
          .map((entry) => join(entry.parentPath, entry.name))
          .filter((path) => !path.includes("/.git/") && !path.endsWith("-cache.json"))
          .sort()
          .map((path) => [
            relative(base, path),
            path.endsWith(".sqlite") ? "" : readFileSync(path, "utf8").replaceAll(KEY, "K"),
          ]),
      ),
    );
  return { home, work, env, python, review, state };
}

for (const spec of cases) {
  await test(`dispatch-check verdict: ${spec.name}`, () => {
    const base = realpathSync(mkdtempSync("/tmp/dispatch-verdict-"));
    try {
      const [engine, oracle] = ["a", "b"].map((name) => {
        mkdirSync(join(base, name));
        return sandbox(spec, join(base, name));
      });
      assert.ok(engine !== undefined && oracle !== undefined);
      for (const side of [engine, oracle]) {
        if (spec.before !== undefined) side.python(spec.before);
        if (spec.recorded === true) side.review();
        if (spec.rewrite !== undefined)
          writeFileSync(join(side.home, "ledger.jsonl"), spec.rewrite);
      }
      const before = engine.state();
      const args = spec.args ?? flags();
      const actual = runDispatchCheck(args, {
        cwd: engine.work,
        assetsPath: engine.env.AGENT_ORCHESTRATION_ASSETS,
        repoRoot: engine.work,
        env: engine.env,
      });
      if (spec.defers === true) {
        assert.equal(actual.status, "defer", JSON.stringify(actual));
        assert.deepEqual(engine.state(), before, "a defer writes nothing");
        if (spec.refused === true)
          assert.equal(oracle.python(args).stdout.includes("dispatch-check: ok"), false);
        return;
      }
      assert.equal(actual.status, "handled", JSON.stringify(actual));
      const expected = oracle.python(args);
      assert.equal(actual.stdout, expected.stdout, expected.stderr);
      assert.equal(actual.exitCode, expected.status);
      assert.equal(expected.stderr, "");
      assert.deepEqual(engine.state(), oracle.state());
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });
}

/** The two locks of a write, each by the file that holds it. */
const reviews = reviewsLockPath;
const writers = (ledger: string): string => `${ledger}.write.lock.sqlite`;
const binding = { event: "select", run_id: "sel-1", ref: "x" };
const late: [string, Fields[], (ledger: string) => string][] = [
  ["reviews lock and sees the cap reached", rounds(3), reviews],
  ["reviews lock and sees a binding", [binding], reviews],
  ["writers' lock and sees a binding", [binding], writers],
];
for (const [name, added, lockOf] of late) {
  await test(`dispatch-check verdict waits for the ${name}`, async () => {
    const base = realpathSync(mkdtempSync("/tmp/dispatch-verdict-"));
    try {
      const side = sandbox({ name }, base);
      const ledger = join(side.home, "ledger.jsonl");
      const started = join(base, "started");
      const entry = new URL("entry.ts", import.meta.url).href;
      const call = [
        flags(),
        {
          cwd: side.work,
          assetsPath: side.env.AGENT_ORCHESTRATION_ASSETS,
          repoRoot: side.work,
          env: side.env,
        },
      ];
      const script = `import { runDispatchCheck } from ${JSON.stringify(entry)};
import { writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(started)}, "");
process.stdout.write(runDispatchCheck(...${JSON.stringify(call)}).status);`;
      let child: ReturnType<typeof spawn> | undefined;
      let output = "";
      let closed: Promise<unknown> | undefined;
      const free = () => assert.fail("the test holds the lock first");
      nodeLocks({ sleep: free }).lock(lockOf(ledger), () => {
        child = spawn(process.execPath, ["--input-type=module", "-e", script], { env: side.env });
        child.stdout?.on("data", (chunk) => (output += String(chunk)));
        closed = new Promise((done) => child?.on("close", done));
        for (let waited = 0; !existsSync(started) && waited < 600; waited++) pause(50);
        // Long enough for the checks made before the lock.
        pause(2000);
        appendFileSync(ledger, lines(...added));
      });
      await closed;
      assert.equal(output, "defer");
      assert.equal(
        readFileSync(ledger, "utf8"),
        lines(receipt(), ...added),
        "nothing but the holder's",
      );
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });
}
