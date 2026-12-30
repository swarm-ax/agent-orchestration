// `selectHold` against `orch.py`: the same hold line and advisories, or a defer.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { loadSelectHost, type HeldCall, selectHold } from "./entry.ts";
import { guarded, handled, type RoutingEnv } from "./types.ts";

const orch = join(import.meta.dirname, "../../../skills/agent-orchestration/scripts/orch.py");
const AVAILABLE = "claude:claude-opus-5-5,codex:gpt-6-2-sol";
const PULL = "github.com/acme/orchard#7";
const BASE = "github.com/acme/orchard";

type Row = Record<string, unknown>;

type Case = {
  name: string;
  call?: Partial<HeldCall>;
  rows?: readonly Row[];
  assets?: readonly string[];
  /** Files under the home, such as plans. */
  files?: Record<string, string>;
  /** More lines of the checkout's policy. */
  policy?: string;
  /** Where the remote's `HEAD` points: the checkout's commit or the one before it. */
  head?: "here" | "before";
  /** The repository the checkout's remote names. */
  remote?: string;
};

const LOCAL = (ref: string, repo = "orchard"): Row => ({
  version: 1,
  kind: "local",
  namespace: repo,
  local_id: ref,
});

const PROVEN: Row = {
  version: 1,
  authority: "github.com",
  repo_path: "acme/orchard",
  kind: "pr",
  item_id: "7",
  proof: { fetch: BASE },
};

/** `count` finished rounds of `ref`. */
const rounds = (count: number, ref: string, identity: Row, repo = "orchard"): Row[] =>
  Array.from({ length: count }, (_, at) => ({
    event: "review-round",
    ts: `2026-03-01T1${at}:00:00+00:00`,
    repo,
    ref,
    run_id: `run-${at}0`,
    ref_identity: identity,
    round: at + 1,
    outcome: "findings",
  }));

const paused = (key: string, cell: string, plan = "p"): Record<string, string> => ({
  [`plans/${plan}.md`]: `# P

## Current state
<!-- orch:paused ${JSON.stringify({ [key]: "wait" })} -->

[repository](https://${BASE})

### Items

| ID | PR/issue | State | Needs owner |
| --- | --- | --- | --- |
| A | ${cell} | pendiente | no |
`,
});

type Sandbox = { root: string; env: RoutingEnv };

function sandbox(spec: Case): Sandbox {
  const root = mkdtempSync(join(tmpdir(), "select-holds-"));
  const [home, work] = [join(root, "home"), join(root, "work")];
  for (const folder of [home, work, join(home, "plans")]) mkdirSync(folder, { recursive: true });
  const assets = [
    "version: 1",
    "providers:",
    "  - id: claude",
    "    status: ok",
    "  - id: codex",
    "    status: ok",
    ...(spec.assets ?? []),
    "",
  ].join("\n");
  writeFileSync(join(home, "assets.yaml"), assets);
  const lines = (spec.rows ?? []).map((row) => `${JSON.stringify(row)}\n`);
  writeFileSync(join(home, "ledger.jsonl"), lines.join(""));
  for (const [name, text] of Object.entries(spec.files ?? {}))
    writeFileSync(join(home, name), text);
  const env = {
    PATH: process.env.PATH,
    HOME: home,
    XDG_STATE_HOME: join(home, "state"),
    AGENT_ORCHESTRATION_ASSETS: join(home, "assets.yaml"),
    LANG: "C.UTF-8",
    PYTHONDONTWRITEBYTECODE: "1",
    TZ: process.env.TZ,
    AO_HOST_ID: "h",
    GIT_CONFIG_NOSYSTEM: "1",
  };
  const git = (...args: string[]): string =>
    spawnSync("git", args, { cwd: work, env, encoding: "utf8" }).stdout.trim();
  git("init", "-q");
  git("remote", "add", "origin", `https://${spec.remote ?? BASE}.git`);
  const policy = `## Orchestration\n\n- Repo-name: orchard\n${spec.policy ?? ""}`;
  writeFileSync(join(work, "AGENTS.md"), policy);
  const commit = ["-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q"];
  git("add", ".");
  git(...commit, "-m", "one");
  const before = git("rev-parse", "HEAD");
  git(...commit, "--allow-empty", "-m", "two");
  if (spec.head !== undefined) {
    const tip = spec.head === "here" ? git("rev-parse", "HEAD") : before;
    git("update-ref", "refs/remotes/origin/main", tip);
    git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
    for (const row of spec.rows ?? []) {
      if (row.base === "$TIP") row.base = tip;
      if (row.head === "$HEAD") row.head = git("rev-parse", "HEAD");
    }
    const written = (spec.rows ?? []).map((row) => `${JSON.stringify(row)}\n`);
    writeFileSync(join(home, "ledger.jsonl"), written.join(""));
  }
  return {
    root,
    env: { cwd: work, assetsPath: env.AGENT_ORCHESTRATION_ASSETS, repoRoot: work, env },
  };
}

/** The lines `selectHold` answers for, as `orch.py` prints them. */
function python(box: Sandbox, call: HeldCall): { said: string[]; held: boolean } {
  const flags: [string, string | undefined][] = [
    ["--ref", call.ref],
    ["--repo", call.repo],
    ["--repo-dir", call.repoDir],
  ];
  const args = flags.flatMap(([flag, value]) => (value === undefined ? [] : [flag, value]));
  const who = ["--role", "reviewer", "--implementer", "claude-opus-5-5", "--available", AVAILABLE];
  const level = ["--complexity", "standard", "--risk", "low"];
  const done = spawnSync("python3", [orch, "select", ...who, ...level, ...args], {
    cwd: box.env.cwd,
    env: { ...box.env.env, _AO_HANDED_OFF: "1" },
    encoding: "utf8",
    timeout: 60_000,
  });
  const lines = done.stdout.split("\n").filter((line) => line !== "");
  // The cap exits 3; a paused plan's hold exits 0.
  const holding = (line: string): boolean =>
    line.startsWith("action: hold ") || (done.status === 3 && line.startsWith("action: "));
  const said = lines.filter((line) => line.startsWith("advisory: ") || holding(line));
  return { said, held: said.some(holding) };
}

/** `review` preferences the host loader does not let through yet. */
function engine(box: Sandbox, call: HeldCall, review?: Map<string, string>) {
  let out: ReturnType<typeof selectHold> | undefined;
  const result = guarded(() => {
    const host = loadSelectHost(box.env);
    if (review !== undefined) host.assets.set("preferences", new Map([["review", review]]));
    out = selectHold(call, host, box.env);
    return handled(0, []);
  });
  return { out, result };
}

const atCap = (ref: string): Row[] => rounds(3, ref, LOCAL(ref));
const foreignRound: Row = {
  event: "review-round",
  ts: "2026-01-01T00:00:00+00:00",
  repo: "grove",
  ref: "#7",
  round: 1,
  result: "clean",
};
const implementation = (base: string): Row => ({
  event: "implementation",
  ts: "2026-01-01T00:00:00+00:00",
  repo: "grove",
  ref: "other-item",
  base,
  head: "b".repeat(40),
});

type Answered = Case & { holds?: boolean; advised?: boolean; review?: Map<string, string> };

const answered: readonly Answered[] = [
  { name: "a label with no history" },
  // The policy is read only when a round could reach the cap.
  { name: "an invalid policy command without rounds", policy: "- Retro land: sh -c 'a && b\n" },
  {
    name: "a quoted policy command beside a round",
    rows: rounds(1, "cut-a", LOCAL("cut-a")),
    policy: "- Retro land: sh -c 'a && b'\n",
  },
  { name: "a label under its cap", rows: rounds(1, "cut-a", LOCAL("cut-a")) },
  { name: "a label at its cap", rows: atCap("cut-a"), holds: true },
  { name: "another label's rounds", rows: atCap("cut-b") },
  {
    name: "a numbered ref at its cap",
    call: { ref: "pr-7" },
    rows: rounds(3, "pr-7", {
      ...LOCAL("pr-7"),
      external: "unverified",
    }),
    holds: true,
  },
  {
    name: "a proven pull request under its cap",
    call: { ref: PULL },
    rows: rounds(2, "github.com-acme-orchard#7", PROVEN),
  },
  {
    name: "a proven pull request at its cap, asking",
    call: { ref: PULL },
    rows: rounds(3, "github.com-acme-orchard#7", PROVEN),
    review: new Map([["on_cap", "ask"]]),
    holds: true,
  },
  {
    name: "a recorded final review overrides the current ask policy",
    call: { ref: PULL, repoDir: "." },
    holds: true,
    review: new Map([["on_cap", "ask"]]),
    rows: [
      ...rounds(1, PULL, PROVEN),
      {
        event: "review-cap",
        repo: "orchard",
        ref: PULL,
        ref_identity: PROVEN,
        decision: "final-review",
      },
    ],
  },
  { name: "a cap from the checkout", call: { repoDir: "." }, rows: atCap("cut-a"), holds: true },
  {
    name: "a cap the repository policy lowers",
    rows: rounds(1, "cut-a", LOCAL("cut-a")),
    policy: '- Review-options: {"max_rounds": 1}\n',
    holds: true,
  },
  {
    name: "another repository, which the policy does not cap",
    call: { repo: "grove" },
    rows: rounds(1, "cut-a", LOCAL("cut-a", "grove"), "grove"),
    policy: '- Review-options: {"max_rounds": 1}\n',
  },
  {
    name: "another repository at the cap",
    call: { repo: "grove" },
    rows: rounds(3, "cut-a", LOCAL("cut-a", "grove"), "grove"),
    holds: true,
  },
  {
    name: "another repository's legacy floor has no cap advisory",
    call: { ref: PULL },
    rows: [{ ...foreignRound, event: "select-floor" }],
  },
  {
    name: "another repository's round under the same number",
    call: { ref: PULL },
    rows: [foreignRound],
    advised: true,
  },
  {
    name: "a plan pausing another pull request",
    call: { ref: PULL },
    files: paused("ref acme/orchard#99", "#99"),
  },
  {
    name: "a plan pausing a pull request no label shares",
    files: paused("ref acme/orchard#99", "#99"),
  },
  {
    name: "a plan based before the remote's tip",
    call: { ref: PULL },
    rows: [implementation("a".repeat(40))],
    head: "before",
  },
  {
    name: "a checkout on the remote's tip",
    call: { ref: PULL },
    rows: [implementation("$TIP")],
    head: "here",
  },
];

for (const spec of answered)
  await test(`selectHold: ${spec.name}`, () => {
    const box = sandbox(spec);
    try {
      const call = { ref: "cut-a", ...spec.call };
      // The port writes nothing, so Python then reads the same state.
      const { out, result } = engine(box, call, spec.review);
      const review = [...(spec.review ?? [])].map(([key, value]) => `    ${key}: ${value}\n`);
      if (review.length > 0)
        appendFileSync(box.env.assetsPath, `preferences:\n  review:\n${review.join("")}`);
      const own = python(box, call);
      assert.equal(result.kind, "handled", JSON.stringify(result));
      assert.equal(own.held, spec.holds === true, own.said.join("\n"));
      const lines = out?.hold === undefined ? [] : [`action: ${out.hold}`];
      assert.deepEqual([...(out?.advisories ?? []), ...lines], own.said);
      assert.equal(out?.shadowed === true, spec.advised === true);
      const printed = own.said.some((line) => line.startsWith("advisory: "));
      assert.equal(printed, spec.advised === true);
    } finally {
      rmSync(box.root, { recursive: true, force: true });
    }
  });

/** `pythonSays`: a line `orch.py` prints for the call, which an answer would have to carry. */
type Defer = Case & { reason: string; review?: Map<string, string>; pythonSays?: string };

const UNVERIFIED: Row = {
  version: 1,
  kind: "unverified",
  item_kind: "unknown",
  item_id: "7",
  claim: "",
};
const LONG = `github.com/${"acme".repeat(8)}/${"orchard".repeat(5)}`;

const deferred: readonly Defer[] = [
  { name: "a blank ref", call: { ref: " " }, reason: "a blank or very long ref" },
  { name: "a very long ref", call: { ref: "a".repeat(65) }, reason: "a blank or very long ref" },
  { name: "a ref of another form", call: { ref: "r#7" }, reason: "ref form needs the claim rules" },
  {
    name: "repository transfers",
    review: new Map([["repo_transfers", "grove"]]),
    reason: "repository transfers",
  },
  {
    name: "a plan pausing the pull request",
    call: { ref: PULL },
    files: paused("ref acme/orchard#7", "#7"),
    reason: "a plan may pause this ref",
  },
  {
    name: "a whole-plan pause on the plan named as the ref",
    files: paused("plan", "other-item", "cut-a"),
    reason: "a plan may pause this ref",
    pythonSays: "action: hold plan cut-a until the owner resumes it",
  },
  {
    name: "a number's own round, which Python advises on",
    call: { ref: "#7" },
    rows: rounds(1, "#7", UNVERIFIED),
    reason: "an unverified number's own rounds print an advisory",
    pythonSays: "advisory: #7 (cap) current=same shadow=unresolved",
  },
  {
    name: "a ref Python cuts short",
    call: { ref: `${LONG}#7` },
    remote: LONG,
    rows: rounds(1, `${LONG}#7`.replaceAll("/", "-").replaceAll("#", "-").slice(0, 64), {
      ...PROVEN,
      repo_path: LONG.slice("github.com/".length),
      proof: { fetch: LONG },
    }),
    reason: "a blank or very long ref",
    pythonSays: "advisory: ",
  },
  {
    name: "a number with a leading zero",
    call: { ref: "007" },
    rows: [foreignRound],
    reason: "a ref Python reads another way",
  },
  {
    name: "a pr number without a dash",
    call: { ref: "pr7" },
    rows: [foreignRound],
    reason: "a ref Python reads another way",
  },
  // Python counts no round under the name an empty ref cleans to.
  {
    name: "the placeholder ref at its cap",
    call: { ref: "item" },
    rows: atCap("item"),
    reason: "a ref Python reads another way",
  },
  {
    name: "a plan pausing the label",
    files: paused("ref cut-a", "cut-a"),
    reason: "a plan may pause this ref",
  },
  {
    name: "a cap decision",
    rows: [
      ...atCap("cut-a"),
      { event: "review-cap", repo: "orchard", ref: "cut-a", ref_identity: LOCAL("cut-a") },
    ],
    reason: "other rows name the pull request",
  },
  {
    name: "a filing of the label",
    rows: [{ event: "filing", repo: "grove", ref: "cut-a" }],
    reason: "other rows name the pull request",
  },
  {
    name: "an invalid policy command beside a round",
    rows: rounds(1, "cut-a", LOCAL("cut-a")),
    policy: "- Retro land: sh -c 'a && b\n",
    reason: "retro land command",
  },
  {
    name: "the label in another repository",
    rows: rounds(1, "cut-a", LOCAL("cut-a", "grove"), "grove"),
    reason: "other rows name the pull request",
  },
  {
    name: "another spelling of the number",
    call: { ref: "pr-7" },
    rows: rounds(1, "PR-7", LOCAL("PR-7")),
    reason: "other rows name the pull request",
  },
  {
    name: "a round without an identity",
    call: { ref: "pr-7" },
    rows: rounds(1, "pr-7", LOCAL("pr-7")).map((row) => ({ ...row, ref_identity: undefined })),
    reason: "other rows name the pull request",
  },
  {
    name: "a local plan that could move here",
    call: { ref: PULL },
    rows: ["implementation", "review-round"].map((event) => ({
      ...implementation("$TIP"),
      event,
      head: "$HEAD",
    })),
    head: "before",
    reason: "a local plan may move its rounds here",
  },
  {
    name: "a --repo-dir below the checkout root",
    call: { repoDir: "pkg" },
    reason: "a --repo-dir below the checkout root needs Python",
  },
];

for (const spec of deferred)
  await test(`selectHold defers: ${spec.name}`, () => {
    const box = sandbox(spec);
    try {
      if (spec.call?.repoDir === "pkg") mkdirSync(join(box.env.cwd, "pkg"));
      const before = readFileSync(join(box.root, "home/ledger.jsonl"), "utf8");
      const call = { ref: "cut-a", ...spec.call };
      const { result } = engine(box, call, spec.review);
      assert.deepEqual(result, { kind: "defer", reason: spec.reason });
      assert.equal(readFileSync(join(box.root, "home/ledger.jsonl"), "utf8"), before);
      // Python writes to the ledger, so it runs last.
      const says = spec.pythonSays;
      if (says !== undefined) {
        const { said } = python(box, call);
        assert.ok(
          said.some((line) => line.startsWith(says)),
          said.join("\n"),
        );
      }
    } finally {
      rmSync(box.root, { recursive: true, force: true });
    }
  });

await test("selectHold refuses an unknown on_cap without writing", () => {
  const box = sandbox({ name: "unknown on_cap", rows: atCap("cut-a") });
  try {
    const ledger = join(box.root, "home/ledger.jsonl");
    const before = readFileSync(ledger, "utf8");
    const { result } = engine(box, { ref: "cut-a" }, new Map([["on_cap", "later"]]));
    assert.deepEqual(result, {
      kind: "handled",
      exitCode: 1,
      stdout:
        "error: unsupported review on_cap policy\n" +
        "action: set review.on_cap to final-review, close-and-redesign, or ask and rerun select\n",
      stderr: "",
    });
    assert.equal(readFileSync(ledger, "utf8"), before);
  } finally {
    rmSync(box.root, { recursive: true, force: true });
  }
});

// The host read the ledger once; the hold is decided from those rows.
await test("selectHold reads no ledger of its own", () => {
  const box = sandbox({ name: "one read", rows: atCap("cut-a") });
  try {
    let out: ReturnType<typeof selectHold> | undefined;
    const result = guarded(() => {
      const host = loadSelectHost(box.env);
      rmSync(join(box.root, "home/ledger.jsonl"));
      out = selectHold({ ref: "cut-a" }, host, box.env);
      return handled(0, []);
    });
    assert.equal(result.kind, "handled", JSON.stringify(result));
    assert.notEqual(out?.hold, undefined);
  } finally {
    rmSync(box.root, { recursive: true, force: true });
  }
});

await test("selectHold defers: a round number written as a float", () => {
  const box = sandbox({ name: "float round", rows: rounds(1, "cut-a", LOCAL("cut-a")) });
  try {
    const ledger = join(box.root, "home/ledger.jsonl");
    writeFileSync(ledger, readFileSync(ledger, "utf8").replace('"round":1', '"round":1.0'));
    const { result } = engine(box, { ref: "cut-a" });
    assert.deepEqual(result, { kind: "defer", reason: "a float in a review round needs Python" });
  } finally {
    rmSync(box.root, { recursive: true, force: true });
  }
});
