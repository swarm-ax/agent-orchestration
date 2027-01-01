// `defer` and `escalate` refusals over a plain assets.yaml: handled cases match orch.py and write
// nothing; every verdict, and any state Python reads first, hands over.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

import { PROCESS_HANG_TIMEOUT_MS } from "../../tooling/process-timeout.fixture.ts";
import { skillFile } from "../skill-dir.ts";
import { dispatchSliceA } from "../slice-router/entry.ts";
import { assets, compare, plain, pool, type Case } from "./select-sandbox.process.test.ts";

const known = "claude:claude-opus-5-5,codex:gpt-6-2-sol";
const worker = ["--complexity", "standard", "--risk", "low"];
const verdict = ["--ref", "PR-1", ...worker, "--available", known];

const dfr = (name: string, args: string[], extra: Partial<Case> = {}): Case => ({
  name: "defer " + name,
  command: "defer",
  args,
  assets: plain,
  ...extra,
});

type Over = {
  role?: string;
  ref?: string;
  current?: string;
  cause?: string;
  available?: string;
  more?: string[];
};
const esc = (name: string, over: Over, extra: Partial<Case> = {}): Case => ({
  name: "escalate " + name,
  command: "escalate",
  args: [
    "--role",
    over.role ?? "implementer",
    "--ref",
    over.ref ?? "PR-42",
    "--current",
    over.current ?? "codex:gpt-6-2-sol@medium",
    "--cause",
    over.cause ?? "rework",
    "--available",
    over.available ?? known,
    ...(over.more ?? []),
  ],
  assets: plain,
  ...extra,
});

const reviewer = { role: "reviewer", more: [...worker, "--implementer", "claude-opus-5-5"] };

const itemRow = (id: string) =>
  `\n### Items\n\n| ID | Item | State | PR / issue | Needs owner |\n| --- | --- | --- | --- | --- |\n| ${id} | Title | pending | - | no |\n`;
const paused = (key: string, row = ""): Partial<Case> => ({
  home: {
    "plans/a.md": `# a\n\n## Current state\n\n- Owner thread: t\n${row}\n<!-- orch:paused {"${key}": "wait"} -->\n`,
  },
});
const linked = (key: string, target = "../notes/a.md", row = ""): Partial<Case> => ({
  home: { "notes/a.md": paused(key, row).home?.["plans/a.md"] ?? "", "plans/b.md": "# b\n" },
  links: { "plans/a.md": target },
});
const quiet = (name: string, extra: string): Case =>
  dfr(name, ["--ref", "X"], { assets: assets(pool("codex", extra)) });

const handled: Case[] = [
  dfr("ref required", ["--ref", ""]),
  dfr("needs without user-hold", ["--ref", "X", "--needs", "T2"]),
  dfr("worker tier required", ["--ref", "X"]),
  dfr("blank available", ["--ref", "X", ...worker, "--available", " , "]),
  dfr("reviewer needs implementer", [...verdict, "--role", "reviewer"]),
  dfr("implementer refuses implementer", [
    ...verdict,
    "--role",
    "implementer",
    "--implementer",
    "x",
  ]),
  dfr("coordination is for orchestrators", [...verdict, "--coordination", "1"]),
  dfr("orchestrator refuses worker flags", [...verdict, "--role", "orchestrator"]),
  dfr("orchestrator needs coordination", [
    "--ref",
    "X",
    "--role",
    "orchestrator",
    "--available",
    known,
  ]),
  dfr("tier floors and an exhausted pool", ["--ref", "X"], {
    assets:
      assets(pool("codex", "exhausted_until: 2099-01-01T00:00:00+00:00")) +
      "preferences:\n  tier_floors:\n    T2: 30\n",
  }),
  dfr("pool busy names no offer", [...verdict, "--pool-busy", "zz=2"]),
  dfr("pool busy entry", [...verdict, "--pool-busy", "codex=a"]),
  dfr("pool busy group entry", [...verdict, "--pool-busy", "codex/=1"]),
  dfr("pool busy without entries", [...verdict, "--pool-busy", ","]),
  dfr("pool cap", [...verdict, "--pool-cap", "0"]),
  dfr("flag without a value", [...verdict, "--pool-busy"]),
  dfr("pause of another item", [...verdict, "--pool-busy", "zz=2"], paused("item item-9")),
  dfr(
    "a linked plan pauses another item",
    [...verdict, "--pool-busy", "zz=2"],
    linked("item item-9"),
  ),
  dfr("paused plan without matching item row", ["--ref", "item-7"], {
    ...paused("plan"),
    python: "defer requires --complexity, --risk, and --available (or --user-hold)",
  }),
  esc("no offers", { available: "," }),
  esc("bad entry", { available: known + ",broken" }),
  esc("unparseable rung", { current: "codex:gpt-6-2-sol" }),
  esc("unknown model", { current: "codex:no-such-model@high" }),
  esc("empty ref", { ref: "" }),
  esc("tier required", {}),
  esc("risk required", { more: ["--complexity", "hard"] }),
  esc("coordination required", { role: "orchestrator" }),
  esc("orchestrator findings need a count", { role: "orchestrator", cause: "findings" }),
  esc("reviewer findings need a count", { ...reviewer, cause: "findings" }),
  esc("reviewer needs implementer", { role: "reviewer", more: worker }),
  esc("unknown implementer", {
    role: "reviewer",
    more: [...worker, "--implementer", "no-such-model"],
  }),
  esc("model not offered", { current: "codex:claude-opus-5-5@high", more: worker }),
  esc("provider not offered", { current: "other:gpt-6-2-sol@high", more: worker }),
  esc("reviewer rung not offered", { ...reviewer, current: "other:gpt-6-2-sol@high" }),
  esc("orchestrator rung not offered", {
    role: "orchestrator",
    current: "other:gpt-6-2-sol@high",
    more: ["--coordination", "1"],
  }),
  esc("dry run keeps the refusal", { more: ["--dry-run"] }),
  esc("dry run shows the next rung", { more: [...worker, "--dry-run"] }),
  esc("an equivalent spelling is offered", {
    current: "codex/GPT-6.2 Sol@high",
    more: [...worker, "--dry-run"],
  }),
  esc("reviewer dry-run decision", { ...reviewer, more: [...reviewer.more, "--dry-run"] }),
  esc("implementer findings read the ledger", { cause: "findings", more: worker }),
  esc("local catalog", {}, { home: { "catalog.local.yaml": "models: []\n" } }),
  esc("ledger", {}, { home: { "ledger.jsonl": "" }, env: { AO_LEDGER_CACHE: "0" } }),
  esc(
    "a harness thread and a git directory",
    {},
    {
      env: { T3CODE_THREAD_ID: "t", GIT_DIR: "/no-such", GIT_COMMON_DIR: "/no-such" },
    },
  ),
  dfr("plans directory", ["--ref", "X"], { home: { "plans/a.md": "# a\n" } }),
  dfr("ledger", ["--ref", "X"], { home: { "ledger.jsonl": "" } }),
  dfr("rotated ledger", ["--ref", "X"], { home: { "ledger-2026.jsonl": "" } }),
  dfr("local catalog", ["--ref", "X"], { home: { "catalog.local.yaml": "models: []\n" } }),
  dfr("large tier floor", ["--ref", "X"], {
    assets: plain + "preferences:\n  tier_floors:\n    T2: 2147483648\n",
  }),
];

const history = "ledger.jsonl.archive-2026010100000000";
const noAssets = (content: string | Uint8Array): Partial<Case> => ({
  assets: null,
  home: { [history]: content },
});
// The disk follows the link before the `..`, so the file Python reads sits outside the home.
const behindLink: Partial<Case> = {
  assets: null,
  assetsAt: "link/../assets.yaml",
  files: { "real/assets.yaml": assets(pool("codex", "tpm_limit: 0")), "real/sub/a": "" },
  links: { link: "../work/real/sub" },
};

const deferred: Case[] = [
  esc("an empty ledger archive without assets", {}, noAssets("")),
  esc(
    "an unreadable ledger archive without assets",
    {},
    {
      ...noAssets(Uint8Array.of(0xff)),
      python: "cannot record escalation",
    },
  ),
  dfr("a ledger archive without assets", ["--ref", "X"], noAssets("")),
  esc(
    "local catalog without assets",
    {},
    {
      assets: null,
      home: { "catalog.local.yaml": "models: []\n" },
    },
  ),
  esc("a parent segment behind a link", {}, { ...behindLink, python: "tpm_limit" }),
  dfr("provider warning", ["--ref", "X"], { assets: assets(pool("codex", "tpm_limit: 0")) }),
  dfr("duplicate provider", ["--ref", "X", "--available", known], {
    assets: assets(pool("codex"), pool("Codex")),
  }),
  dfr("trailing slash", ["--ref", "X"], { assetsAt: "assets.yaml/" }),
  dfr("parent in the assets path", ["--ref", "X"], { assetsAt: "x/../assets.yaml" }),
  dfr("parent in the working directory", ["--ref", "X"], {
    cwd: "sub/..",
    files: { "sub/a": "" },
  }),
  dfr("assets is a directory", ["--ref", "X"], { assetsAt: "." }),
  dfr("the item is paused", ["--ref", "item-7"], {
    ...paused("item item-7", itemRow("item-7")),
    python: "hold item a/item-7 until the owner resumes it",
  }),
  dfr("the plan is paused", ["--ref", "item-7"], {
    ...paused("plan", itemRow("item-7")),
    python: "hold plan a until the owner resumes it",
  }),
  dfr("a linked plan pauses the item", ["--ref", "item-7"], {
    ...linked("item item-7", "../notes/a.md", itemRow("item-7")),
    reason: "a plan may pause this item",
    python: "hold item a/item-7 until the owner resumes it",
  }),
  dfr("a dangling linked plan", ["--ref", "item-7"], {
    ...linked("plan", "../notes/none.md"),
    reason: "plan is a dangling link or unreadable",
  }),
  dfr("a forge ref beside pauses", ["--ref", "#7"], paused("item item-9")),
  dfr("broken preferences.models", ["--ref", "X"], {
    assets: plain + "preferences:\n  models: nope\n",
  }),
  dfr("an approval", ["--ref", "X"], {
    assets: plain + "preferences:\n  approved_fast: nope\n",
  }),
  quiet("an unknown status", "status_note: x\n    groups: [{name: g, status: maybe}]"),
  quiet("a manual reset", "manual_reset: true"),
  quiet("a bad effort", "efforts: [huge]"),
  dfr("a pool busy quota group", [...verdict, "--pool-busy", "codex/g=1,zz=1"]),
  esc("non-ASCII implementer", {
    role: "reviewer",
    more: [...worker, "--implementer", "opus\u00e9"],
  }),
  esc("provider warning", {}, { assets: assets(pool("codex", "tpm_limit: 0")) }),
];

const url = "--ref=https://github.com/example/example/pull/42?tab=files";
const sel = (name: string, args: string[], extra: Partial<Case>): Case => ({
  name: "select " + name,
  args,
  assets: plain,
  ...extra,
});

// Ordinary invalid choices match Python's diagnostic exactly.
const bare = "--ref=https://github.com/example/example/pull/42";
const bad = (name: string, ...args: string[]): Case =>
  sel(name, ["--available", known, ...args], {});
handled.push(
  bad("an unknown complexity", "--complexity", "simple", "--risk", "low"),
  bad("another unknown complexity", "--complexity=medium"),
  bad("an empty choice", "--risk="),
  bad("an unknown role", "--role", "zzz"),
  bad("an unknown phase", "--phase", "x"),
  bad("a repeated shared letter counted once", "--risk", "lll"),
  bad("a choice after a bare URL", "--complexity", "medium", bare),
  dfr("a URL ref loses its query", [url, "--ref=X", "--pool-busy"]),
  dfr("a bare URL", [bare, "--pool-busy"]),
  bad("a quoted choice", "--complexity", "it's"),
  bad("a hinted choice", "--complexity", "harder"),
  bad("a user in a URL", "--complexity=medium", "--ref=https://u@github.com/a/b/pull/1"),
  bad("a fragment in a URL", "--complexity=medium", `${bare}/files#x`),
);

await compare(handled, deferred);

// A blocked synchronous read cannot be timed out from inside, so the dispatch runs in a child.
const entry = new URL("../slice-router/entry.ts", import.meta.url).href;
const script = `
import { dispatchSliceA } from ${JSON.stringify(entry)};
const [command, cwd, assets] = process.argv.slice(1);
const route = {
  assets: { preferences: { runtime: { engine: "ts" } } },
  env: { PATH: process.env.PATH, AGENT_ORCHESTRATION_ASSETS: assets },
  nativeAvailable: true,
  nodeAvailable: true,
};
const argv = command === "select" ? ["--available", "a:b", "--role", "orchestrator"] : ["--ref", "X"];
process.stdout.write(dispatchSliceA(command, argv, { cwd, route }).status);
`;

for (const [command, name] of [
  ["defer", "assets.yaml"],
  ["select", "assets.yaml"],
  ["select", "catalog.local.yaml"],
] as const)
  await test(`${command}: a ${name} FIFO without a writer defers without blocking`, () => {
    const sandbox = mkdtempSync("/tmp/fifo-assets-");
    try {
      const path = join(sandbox, "assets.yaml");
      if (name !== "assets.yaml") writeFileSync(path, plain);
      assert.equal(spawnSync("mkfifo", [join(sandbox, name)]).status, 0);
      const child = spawnSync(
        process.execPath,
        ["--input-type=module", "-e", script, command, sandbox, path],
        { encoding: "utf8", timeout: PROCESS_HANG_TIMEOUT_MS },
      );
      assert.equal(child.signal, null, "the read blocked");
      assert.equal(child.stdout, "defer", child.stderr);
    } finally {
      rmSync(sandbox, { recursive: true, force: true });
    }
  });

for (const [name, file, kind, withAssets, exit] of [
  ["no git or assets", "AGENTS.md", "mode", false, 1],
  ["unreadable primary policy", ".agents/orchestration.md", "directory", true, 1],
  ["unreadable fallback policy", "AGENTS.md", "directory", true, 1],
  ["invalid UTF-8", ".agents/orchestration.md", "utf8", false, 0],
  ["shadowed fallback", "AGENTS.md", "shadowed", false, 0],
] as const) {
  await test(`select policy parity: ${name}`, () => {
    const sandbox = mkdtempSync("/tmp/select-policy-");
    try {
      const path = join(sandbox, file);
      if (file.startsWith(".agents") || kind === "shadowed") mkdirSync(join(sandbox, ".agents"));
      if (kind === "shadowed")
        writeFileSync(join(sandbox, ".agents/orchestration.md"), "# Primary policy\n");
      if (kind === "mode") writeFileSync(path, "# policy\n", { mode: 0 });
      else if (kind === "utf8") writeFileSync(path, Buffer.from([0xff]));
      else mkdirSync(path);
      const assetsPath = join(sandbox, "assets.yaml");
      if (withAssets) {
        writeFileSync(assetsPath, plain);
        assert.equal(spawnSync("git", ["init", "-q", sandbox]).status, 0);
      }
      const before = readdirSync(sandbox).sort();
      const mtime = statSync(path).mtimeMs;
      const env = {
        AGENT_ORCHESTRATION_ASSETS: assetsPath,
        HOME: sandbox,
        PATH: process.env.PATH,
      };
      const argv = [
        "--available",
        known,
        ...worker,
        ...(withAssets ? ["--override", "codex:gpt-6-2-sol@medium"] : []),
      ];
      const oracle = spawnSync(
        "python3",
        ["-I", "-B", skillFile("scripts/orch.py"), "select", ...argv],
        {
          cwd: sandbox,
          env: { ...env, AO_ENGINE: "python", _AO_HANDED_OFF: "1" },
          encoding: "utf8",
          timeout: PROCESS_HANG_TIMEOUT_MS,
        },
      );
      assert.ifError(oracle.error);
      assert.equal(oracle.status, exit, oracle.stdout + oracle.stderr);
      if (exit === 1) assert.ok(oracle.stdout.includes("policy --check"));
      const answer = dispatchSliceA("select", argv, {
        cwd: sandbox,
        repoRoot: withAssets ? sandbox : "",
        route: {
          assets: { preferences: { runtime: { engine: "ts" } } },
          env,
          nativeAvailable: true,
          nodeAvailable: true,
        },
      });
      if (exit === 1) {
        assert.equal(answer.status, "handled");
        assert.equal(answer.exitCode, exit);
        assert.equal(
          answer.stdout,
          "error: repository policy cannot be read\naction: repair the repository policy files and rerun select\n",
        );
        assert.equal(answer.stderr, "");
      } else {
        assert.equal(answer.status, "defer");
        assert.equal(answer.reason, "repository policy cannot be read");
      }
      assert.deepEqual(readdirSync(sandbox).sort(), before);
      assert.equal(statSync(path).mtimeMs, mtime);
    } finally {
      rmSync(sandbox, { recursive: true, force: true });
    }
  });
}
