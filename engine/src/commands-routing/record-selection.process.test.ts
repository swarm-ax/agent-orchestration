// Differential of the reviewer `select` record against orch.py. Python runs twice on copies of
// one sandbox: without a run ID, whose action is the pick's own, and with it, whose receipt is the
// pick. The port then records that pick on a third copy, and the appended rows must match.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  appendFileSync,
  chmodSync,
  copyFileSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { isDict, pyJsonLoads } from "../commands/landing/forge/py-json.ts";
import type { PyObject } from "../commands/landing/forge/py-json.ts";
import { pythonRegex } from "../parity/regex.ts";
import {
  loadSelectHost,
  recordSelection,
  type RecordedCall,
  type RecordedPick,
  runInputs,
} from "./entry.ts";
import { guarded, handled, type RoutingEnv } from "./types.ts";

const orch = join(import.meta.dirname, "../../../skills/agent-orchestration/scripts/orch.py");
const AVAILABLE = "claude:claude-opus-5-5,codex:gpt-6-2-sol";

const assetsText = (...more: string[]): string =>
  [
    "version: 1",
    "providers:",
    "  - id: claude",
    "    status: ok",
    "  - id: codex",
    "    status: ok",
    ...more,
    "",
  ].join("\n");

type Case = {
  name: string;
  call?: Partial<RecordedCall>;
  assets?: string;
  /** More files beside the assets. */
  home?: Record<string, string>;
  /** The checkout's Repo-name; `""` leaves the policy out. */
  named?: string;
  shadowed?: boolean;
  /** A second checkout at `../other` declaring this Repo-name. */
  other?: string;
  /** A `pkg` folder of the checkout declaring this Repo-name; `""` declares none. */
  nested?: string;
};

type Sandbox = { root: string; env: RoutingEnv };

function sandbox(spec: Case): Sandbox {
  const root = mkdtempSync(join(tmpdir(), "record-select-"));
  const [home, work] = [join(root, "home"), join(root, "work")];
  for (const folder of [home, work]) mkdirSync(folder);
  writeFileSync(join(home, "assets.yaml"), spec.assets ?? assetsText());
  writeFileSync(join(home, "ledger.jsonl"), "");
  for (const [name, text] of Object.entries(spec.home ?? {})) writeFileSync(join(home, name), text);
  const env = {
    PATH: process.env.PATH,
    HOME: home,
    XDG_STATE_HOME: join(home, "state"),
    AGENT_ORCHESTRATION_ASSETS: join(home, "assets.yaml"),
    LANG: "C.UTF-8",
    PYTHONDONTWRITEBYTECODE: "1",
    TZ: process.env.TZ,
    AO_HOST_ID: "h",
  };
  const gitSetupEnv = {
    ...env,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_COUNT: "2",
    GIT_CONFIG_KEY_0: "maintenance.auto",
    GIT_CONFIG_VALUE_0: "false",
    GIT_CONFIG_KEY_1: "gc.auto",
    GIT_CONFIG_VALUE_1: "0",
  };
  const initRepo = (dir: string) => {
    assert.equal(
      spawnSync(
        "git",
        ["-c", "maintenance.auto=false", "-c", "gc.auto=0", "init", "-q", "--template=", dir],
        { env: gitSetupEnv },
      ).status,
      0,
    );
    assert.equal(
      spawnSync("git", ["-C", dir, "config", "--local", "maintenance.auto", "false"], {
        env: gitSetupEnv,
      }).status,
      0,
    );
    assert.equal(
      spawnSync("git", ["-C", dir, "config", "--local", "gc.auto", "0"], { env: gitSetupEnv })
        .status,
      0,
    );
  };
  initRepo(work);
  spawnSync("git", ["remote", "add", "origin", "https://github.com/acme/orchard.git"], {
    cwd: work,
    env,
  });
  const named = spec.named ?? "orchard";
  if (named !== "")
    writeFileSync(join(work, "AGENTS.md"), `## Orchestration\n\n- Repo-name: ${named}\n`);
  if (spec.nested !== undefined) {
    mkdirSync(join(work, "pkg"));
    if (spec.nested !== "")
      writeFileSync(
        join(work, "pkg/AGENTS.md"),
        `## Orchestration\n\n- Repo-name: ${spec.nested}\n`,
      );
  }
  if (spec.other !== undefined) {
    const other = join(root, "other");
    initRepo(other);
    writeFileSync(join(other, "AGENTS.md"), `## Orchestration\n\n- Repo-name: ${spec.other}\n`);
  }
  return {
    root,
    env: { cwd: work, assetsPath: env.AGENT_ORCHESTRATION_ASSETS, repoRoot: work, env },
  };
}

const BASE: RecordedCall = { complexity: "standard", risk: "low", ref: "item-1" };

function python(box: Sandbox, call: RecordedCall): { action: string; status: number | null } {
  const flags: [string, string | undefined][] = [
    ["--complexity", call.complexity],
    ["--risk", call.risk],
    ["--ref", call.ref],
    ["--repo", call.repo],
    ["--repo-dir", call.repoDir],
    ["--rubric", call.rubric],
  ];
  const args = flags.flatMap(([flag, value]) => (value === undefined ? [] : [flag, value]));
  if (call.runId !== undefined) args.push(`--run-id=${call.runId}`);
  const who = ["--role", "reviewer", "--implementer", "claude-opus-5-5", "--available", AVAILABLE];
  const done = spawnSync("python3", ["-I", orch, "select", ...who, ...args], {
    cwd: box.env.cwd,
    env: { ...box.env.env, _AO_HANDED_OFF: "1" },
    encoding: "utf8",
  });
  const line = done.stdout.split("\n").find((text) => text.startsWith("action: "));
  return {
    action: line?.slice("action: ".length) ?? done.stdout + done.stderr,
    status: done.status,
  };
}

const rows = (box: Sandbox): PyObject[] =>
  readFileSync(join(box.root, "home/ledger.jsonl"), "utf8")
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => pyJsonLoads(line) as PyObject);

const TS = pythonRegex('"ts":"[^"]*"');
const KEY = pythonRegex('"idempotency_key":"[0-9a-f]{32}"');
const IDS = pythonRegex("[0-9a-f]{32}", "g");

/** The rows Python writes, but for what differs from one run to the next. */
const comparable = (box: Sandbox): string[] =>
  readFileSync(join(box.root, "home/ledger.jsonl"), "utf8")
    .split("\n")
    .map((line) =>
      line.replace(TS, '"ts":""').replace(KEY, '"idempotency_key":""').replace(IDS, "ID"),
    );

const textOf = (row: PyObject, key: string): string => row.get(key) as string;

/** The pick Python ranked, read back from the receipt it wrote. */
function pickOf(box: Sandbox, action: string): RecordedPick {
  const receipt = rows(box).find((row) => row.get("event") === "select-receipt");
  assert.ok(receipt !== undefined, "Python wrote no receipt");
  const scores = receipt.get("score_breakdown");
  const mask = receipt.get("quota_reason_mask");
  assert.ok(isDict(scores) && isDict(mask));
  return {
    poolId: textOf(receipt, "provider_instance"),
    rung: textOf(receipt, "rung"),
    serviceTier: textOf(receipt, "service_tier"),
    candidates: receipt.get("candidates") as string[],
    scoreBreakdown: scores,
    provisional: receipt.get("provisional") as boolean,
    quotaReasonMask: mask,
    action,
  };
}

function record(box: Sandbox, call: RecordedCall, pick: RecordedPick) {
  let out: unknown;
  const result = guarded(() => {
    out = recordSelection(call, loadSelectHost(box.env), pick, box.env);
    return handled(0, []);
  });
  return { result, out: out as { action: string } | undefined };
}

function copy(box: Sandbox): Sandbox {
  const root = `${box.root}-copy`;
  cpSync(box.root, root, { recursive: true });
  const home = join(root, "home");
  const env = { ...box.env.env, HOME: home, XDG_STATE_HOME: join(home, "state") };
  const assetsPath = join(home, "assets.yaml");
  return {
    root,
    env: {
      cwd: join(root, "work"),
      assetsPath,
      repoRoot: join(root, "work"),
      env: { ...env, AGENT_ORCHESTRATION_ASSETS: assetsPath },
    },
  };
}

function withCopies(spec: Case, run: (boxes: readonly [Sandbox, Sandbox, Sandbox]) => void): void {
  const first = sandbox(spec);
  const boxes: Sandbox[] = [first];
  try {
    const ranked = copy(first);
    boxes.push(ranked);
    const port = sandbox(spec);
    boxes.push(port);
    run([first, ranked, port]);
  } finally {
    for (const box of boxes) rmSync(box.root, { recursive: true, force: true });
  }
}

const same: readonly Case[] = [
  { name: "a GitHub pull URL", call: { ref: "https://github.com/acme/orchard/pull/7" } },
  { name: "a plain ref" },
  { name: "a bare number ref", call: { ref: "#12" } },
  { name: "a pull request a remote proves", call: { ref: "github.com/acme/orchard#7" } },
  { name: "a ref named after its pull request", call: { ref: "pr-7" } },
  {
    name: "a rubric given out of order",
    call: { rubric: "deps=1, size=2,uncertainty=0,consequences=1,verification=0,coordination=2" },
  },
  { name: "high risk", call: { risk: "high", complexity: "hard" } },
  {
    name: "another repository by an old name",
    call: { repo: "old/grove" },
    assets: assetsText("preferences:", "  ledger:", "    repo_aliases:", "      grove: meadow"),
  },
  {
    name: "another repository's round under the same number",
    call: { ref: "github.com/acme/orchard#7" },
    home: { "ledger.jsonl": foreignRound() },
    shadowed: true,
  },
  { name: "a second checkout named by --repo-dir", call: { repoDir: "../other" }, other: "grove" },
  { name: "--repo-dir naming the checkout root", call: { repoDir: "." } },
  { name: "a gate index about another ref", home: { "ledger.jsonl.gates.json": gates("#99") } },
];

function foreignRound(): string {
  const at = { ts: "2026-01-01T00:00:00+00:00", event: "review-round", repo: "grove", ref: "#7" };
  return JSON.stringify({ ...at, round: 1, result: "clean" }) + "\n";
}

function gates(ref: string): string {
  const entry = {
    gate: "select",
    ref: `orchard/${ref}`,
    reason: "review-cap",
    inputs: null,
    grants: {},
    retry_after: null,
    followups: [],
  };
  return JSON.stringify({ [`select:orchard/${ref}`]: entry }) + "\n";
}

for (const spec of same)
  await test(`record: ${spec.name}`, () => {
    withCopies(spec, ([floor, ranked, port]) => {
      const call = { ...BASE, ...spec.call };
      const own = python(floor, call);
      assert.equal(own.status, 0, own.action);
      const floorPort = copy(port);
      try {
        const bound = python(ranked, { ...call, runId: "run-1" });
        assert.equal(bound.status, 0, bound.action);
        const pick = { ...pickOf(ranked, own.action), shadowed: spec.shadowed === true };
        const receipt = record(port, { ...call, runId: "run-1" }, pick);
        assert.equal(receipt.result.kind, "handled", JSON.stringify(receipt.result));
        assert.equal(receipt.out?.action, bound.action);
        assert.deepEqual(comparable(port), comparable(ranked));
        const plain = record(floorPort, call, pick);
        assert.equal(plain.result.kind, "handled", JSON.stringify(plain.result));
        assert.equal(plain.out?.action, own.action);
        assert.deepEqual(comparable(floorPort), comparable(floor));
      } finally {
        rmSync(floorPort.root, { recursive: true, force: true });
      }
    });
  });

await test("record: a fresh ID for `auto`, and one that reads as a flag", () => {
  withCopies({ name: "" }, ([floor, ranked, port]) => {
    const pick =
      (python(ranked, { ...BASE, runId: "run-1" }), pickOf(ranked, python(floor, BASE).action));
    const fresh = record(port, { ...BASE, runId: "auto" }, pick);
    const id = textOf(rows(port).at(-1) as PyObject, "run_id");
    assert.match(id, pythonRegex("^[0-9a-f]{32}$"));
    assert.equal(fresh.out?.action.endsWith(`--selection ${id} ...`), true, fresh.out?.action);
    const dashed = record(port, { ...BASE, runId: "-r" }, pick);
    assert.equal(dashed.out?.action.endsWith("--selection=-r ..."), true, dashed.out?.action);
    const firm = record(
      port,
      { ...BASE, runId: "run-2" },
      {
        ...pick,
        action: "dispatch reviewer x now; mark it provisional (log --provisional); tail",
      },
    );
    const bound = "dispatch reviewer x now; tail; bind its run";
    assert.equal(firm.out?.action.startsWith(bound), true, firm.out?.action);
  });
});

type Defer = Case & {
  reason: string;
  pick?: Partial<RecordedPick>;
  env?: Record<string, string>;
};

const PICK: RecordedPick = {
  poolId: "codex",
  rung: "codex:gpt-6-2-sol@high",
  serviceTier: "default",
  candidates: ["codex:gpt-6-2-sol@high"],
  scoreBreakdown: new Map(),
  provisional: false,
  quotaReasonMask: new Map(),
  action: "dispatch reviewer",
};

void test("a checkout ENOENT during recording stays a defer", (t) => {
  const box = sandbox({ name: "checkout disappeared" });
  try {
    const host = loadSelectHost(box.env);
    const native = realpathSync.native;
    t.mock.method(realpathSync, "native", (path: string) => {
      if (path === box.env.cwd)
        throw Object.assign(new Error("checkout disappeared"), { code: "ENOENT" });
      return native(path);
    });
    const args = { ...BASE, repoDir: box.env.cwd, runId: "run-1" };
    const result = guarded(() => handled(0, [recordSelection(args, host, PICK, box.env).action]));
    assert.deepEqual(result, { kind: "defer", reason: "checkout disappeared" });
  } finally {
    rmSync(box.root, { recursive: true, force: true });
  }
});

void test("a ledger access failure is reported before opening any lock", () => {
  const box = sandbox({ name: "inaccessible ledger" });
  try {
    const host = loadSelectHost(box.env);
    const ledger = host.ledger;
    // Administrators can write through chmod. A regular file cannot be a directory on any platform.
    if (process.getuid?.() === 0 || process.platform === "win32") host.ledger += "/ledger.jsonl";
    else chmodSync(ledger, 0o400);
    const result = recordSelection({ ...BASE, runId: "run-1" }, host, PICK, box.env);
    assert.deepEqual(result, { action: "restore ledger access and rerun select", failed: true });
    assert.ok(!existsSync(ledger + ".reviews.lock.sqlite"));
    assert.ok(!existsSync(ledger + ".write.lock.sqlite"));
  } finally {
    rmSync(box.root, { recursive: true, force: true });
  }
});

const TAKEN = JSON.stringify({ ts: "2026-01-01T00:00:00+00:00", event: "select", run_id: "run-1" });

const deferred: readonly Defer[] = [
  {
    name: "a follow-up to record",
    pick: { followup: { needs: "!claude/standard" } },
    reason: "a follow-up would be written",
  },
  { name: "a blank ref", call: { ref: "  " }, reason: "a blank ref" },
  ...["basket", ""].map((nested) => ({
    name: `a --repo-dir below the checkout root${nested === "" ? "" : " with its own policy"}`,
    call: { repoDir: "pkg" },
    nested,
    reason: "a --repo-dir below the checkout root needs Python",
  })),
  {
    name: "a pull request no remote proves",
    call: { ref: "github.com/acme/grove#7" },
    reason: "no remote proves the ref",
  },
  {
    name: "a run ID already used",
    home: { "ledger.jsonl": TAKEN + "\n" },
    reason: "the run ID is refused",
  },
  { name: "a run ID Python refuses", call: { runId: "a b" }, reason: "the run ID is refused" },
  { name: "an empty run ID", call: { runId: "" }, reason: "the run ID is refused" },
  { name: "a short rubric", call: { rubric: "size=1" }, reason: "the rubric is refused" },
  {
    name: "a score given twice",
    call: {
      rubric: "size=1,size=1,uncertainty=0,deps=0,consequences=0,verification=0,coordination=0",
    },
    reason: "the rubric is refused",
  },
  {
    name: "a score out of range",
    call: { rubric: "size=3,uncertainty=0,deps=0,consequences=0,verification=0,coordination=0" },
    reason: "the rubric is refused",
  },
  {
    name: "a pending select gate for the ref",
    call: { ref: "#12" },
    home: { "ledger.jsonl.gates.json": gates("#12") },
    reason: "a pending select gate would resolve",
  },
  {
    name: "a pending gate under the checkout's name, with another --repo",
    call: { ref: "#12", repo: "meadow" },
    home: { "ledger.jsonl.gates.json": gates("#12") },
    reason: "a pending select gate would resolve",
  },
  {
    name: "a repository-qualified label",
    call: { ref: "other#7" },
    reason: "ref form needs the claim rules",
  },
  {
    name: "a gate index entry Python drops",
    home: { "ledger.jsonl.gates.json": '{"select:x/y":{}}\n' },
    reason: "the gate index holds an invalid entry",
  },
  {
    name: "a gate index that is not a table",
    home: { "ledger.jsonl.gates.json": "[]\n" },
    reason: "the gate index needs Python",
  },
  { name: "another time zone", env: { TZ: "Etc/GMT+7" }, reason: "the time zone needs Python" },
];

const listing = (dir: string): string =>
  readdirSync(dir, { recursive: true })
    .map((name) => {
      const info = lstatSync(join(dir, String(name)));
      return info.isFile() ? `${String(name)} ${info.size} ${info.mtimeMs}` : String(name);
    })
    .toSorted()
    .join("\n");

for (const spec of deferred)
  await test(`record defers: ${spec.name}`, () => {
    const box = sandbox(spec);
    try {
      const env = { ...box.env, env: { ...box.env.env, ...spec.env } };
      const before = listing(box.root);
      const call = { ...BASE, runId: "run-1", ...spec.call };
      const { result } = record({ ...box, env }, call, { ...PICK, ...spec.pick });
      assert.deepEqual(result, { kind: "defer", reason: spec.reason });
      assert.equal(listing(box.root), before);
      assert.ok(existsSync(join(box.root, "home/ledger.jsonl")));
    } finally {
      rmSync(box.root, { recursive: true, force: true });
    }
  });

const line = (row: object): string => `${JSON.stringify(row)}\n`;
const ROUND = line({ ts: "2026-01-01T00:00:00+00:00", event: "review-round", ref: "item-2" });
/** One more line of the file, as a concurrent writer of its format would leave it. */
function changed(path: string): void {
  mkdirSync(join(path, ".."), { recursive: true });
  if (path.endsWith("HEAD")) return writeFileSync(path, "ref: refs/heads/elsewhere\n");
  if (path.endsWith("packed-refs"))
    return writeFileSync(path, `${"a".repeat(40)} refs/remotes/origin/HEAD\n`);
  appendFileSync(path, path.endsWith("config") ? "[x]\n\ty = z\n" : "\n# changed\n");
}

const TAIL_CHANGED = "the ledger changed meanwhile";

const appendedSince: readonly [string, (ledger: string) => void, string | undefined][] = [
  ["a selection took the run ID", (l) => appendFileSync(l, `${TAKEN}\n`), TAIL_CHANGED],
  ["a review round", (l) => appendFileSync(l, ROUND), TAIL_CHANGED],
  ["a line still being written", (l) => appendFileSync(l, '{"event":'), TAIL_CHANGED],
  [
    "a rotation",
    (l) => {
      renameSync(l, `${l}.archive-0000000000000001`);
      writeFileSync(l, "");
    },
    TAIL_CHANGED,
  ],
  [
    "a replaced file",
    (l) => {
      copyFileSync(l, `${l}.tmp`);
      renameSync(`${l}.tmp`, l);
    },
    TAIL_CHANGED,
  ],
  ["a new archive", (l) => writeFileSync(`${l}.archive-0000000000000001`, ""), TAIL_CHANGED],
  ["a whole row not yet ended", (l) => appendFileSync(l, '{"event":"usage"}'), TAIL_CHANGED],
  ["a cooldown", (l) => appendFileSync(l, line({ event: "capacity" })), TAIL_CHANGED],
  ...["implementation", "self-review", "complete", "select", "select-receipt"].map(
    (event): (typeof appendedSince)[number] => [
      `identity evidence: ${event}`,
      (l) => appendFileSync(l, line({ event })),
      TAIL_CHANGED,
    ],
  ),
  ["a line that is no object", (l) => appendFileSync(l, "123\n"), TAIL_CHANGED],
  ...(
    [
      ["the assets changing", "home/assets.yaml"],
      ["the checkout policy changing", "work/AGENTS.md"],
      ["a policy file appearing", "work/.agents/orchestration.md"],
      ["the git config changing", "work/.git/config"],
      ["the git HEAD changing", "work/.git/HEAD"],
      ["the packed remote HEAD appearing", "work/.git/packed-refs"],
    ] as const
  ).map(([name, file]): (typeof appendedSince)[number] => [
    name,
    (l) => changed(join(l, "../..", file)),
    "the host changed meanwhile",
  ]),
  ["a line of one byte-order mark", (l) => appendFileSync(l, "\ufeff\n"), TAIL_CHANGED],
  ...(
    [
      ["a plan being written", (home) => changed(join(home, "plans/p.md"))],
      ["a local catalog appearing", (home) => changed(join(home, "catalog.local.yaml"))],
      [
        "a policy path turning into a directory",
        (home) => mkdirSync(join(home, "../other/.agents/orchestration.md"), { recursive: true }),
      ],
      [
        "a policy path turning into a dangling link",
        (home) => {
          renameSync(join(home, "../other/AGENTS.md"), join(home, "../other/old"));
          symlinkSync("nowhere", join(home, "../other/AGENTS.md"));
        },
      ],
    ] as const satisfies ReadonlyArray<readonly [string, (home: string) => unknown]>
  ).map(([name, change]): (typeof appendedSince)[number] => [
    name,
    (l) => void change(join(l, "..")),
    "the host changed meanwhile",
  ]),
  ["a usage row", (l) => appendFileSync(l, line({ event: "usage" })), undefined],
];

await test("record after the host's read: a ledger whose last line was not ended", () => {
  const box = sandbox({ name: "open", home: { "ledger.jsonl": '{"event":"usage"}' } });
  try {
    const result = guarded(() => {
      const host = loadSelectHost(box.env);
      recordSelection({ ...BASE, runId: "run-1" }, host, PICK, box.env);
      return handled(0, []);
    });
    assert.equal(
      result.kind === "defer" ? result.reason : "handled",
      "the ledger lacks a final newline",
    );
    assert.equal(readFileSync(join(box.root, "home/ledger.jsonl"), "utf8"), '{"event":"usage"}');
  } finally {
    rmSync(box.root, { recursive: true, force: true });
  }
});

for (const [name, change, reason] of appendedSince)
  await test(`record after the host's read: ${name}`, () => {
    const box = sandbox({
      name,
      other: "other",
      home: { "ledger.jsonl": line({ event: "usage" }) },
    });
    try {
      // The second checkout is one the writer's own policy check never reads.
      const host = loadSelectHost(box.env, "../other");
      change(join(box.root, "home/ledger.jsonl"));
      // The locks a deferred record leaves are Python's own.
      const unlocked = () =>
        listing(box.root)
          .split("\n")
          .filter((entry) => !entry.includes(".lock.sqlite"));
      const before = unlocked();
      const result = guarded(() => {
        recordSelection({ ...BASE, runId: "run-1" }, host, PICK, box.env);
        return handled(0, []);
      });
      assert.equal(result.kind === "defer" ? result.reason : undefined, reason);
      if (reason !== undefined) assert.deepEqual(unlocked(), before);
    } finally {
      rmSync(box.root, { recursive: true, force: true });
    }
  });

await test("record after the host's read: a floor row too is not written over a changed host", () => {
  const box = sandbox({ name: "floor", home: { "ledger.jsonl": "" } });
  try {
    const host = loadSelectHost(box.env);
    changed(join(box.root, "work/AGENTS.md"));
    const result = guarded(() => {
      recordSelection(BASE, host, PICK, box.env);
      return handled(0, []);
    });
    assert.equal(result.kind === "defer" ? result.reason : "handled", "the host changed meanwhile");
    assert.equal(readFileSync(join(box.root, "home/ledger.jsonl"), "utf8"), "");
  } finally {
    rmSync(box.root, { recursive: true, force: true });
  }
});

await test("runInputs: a run ID and rubric the record accepts", () => {
  const box = sandbox({ name: "" });
  try {
    const host = loadSelectHost(box.env);
    assert.deepEqual(runInputs({ ...BASE, runId: "run-1" }, host), {
      runId: "run-1",
      rubric: null,
    });
  } finally {
    rmSync(box.root, { recursive: true, force: true });
  }
});
