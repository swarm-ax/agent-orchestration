import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";

import { guardDefer } from "../../tooling/parity/write-guard.ts";
import { RETRO_COMMANDS, runRetroCommand } from "./entry.ts";

// Differential parity: every case runs the real orch.py in a throwaway HOME and the TS port on the
// same files. `handled` cases must match stdout, stderr and exit code byte for byte and leave the
// sandbox untouched; `defer` cases must hand over to Python (the port refuses to guess).
const root = new URL("../../../", import.meta.url).pathname;
const oracle = process.env.ORCH_BIN ?? "";
const orch =
  oracle !== ""
    ? { file: oracle, lead: [] as string[] }
    : { file: "python3", lead: [join(root, "skills/agent-orchestration/scripts/orch.py")] };

type Case = {
  name: string;
  /** The command followed by its arguments. */
  args: string[];
  /** Files below the working directory. */
  files?: Record<string, string>;
  /** Files below the assets directory (`assets.yaml`, `plans/…`, `ledger.jsonl`). */
  home?: Record<string, string>;
  /** Symbolic links: path -> target, below the working directory or the assets directory. */
  links?: { home?: Record<string, string>; work?: Record<string, string> };
  /** Create the assets directory even when nothing is in it. */
  emptyAssetsDir?: boolean;
  /** Extra process environment. */
  env?: Record<string, string>;
  /** Point `AGENT_ORCHESTRATION_ASSETS` at this file below the sandbox root. */
  assetsEnv?: string;
  /** Reach HOME through a symbolic link, as a macOS /tmp does. */
  linkedHome?: boolean;
  /** Create the working directory under this name (default `work`). */
  workName?: string;
  defers?: boolean;
};

const c = (name: string, args: string[], extra: Partial<Case> = {}): Case => ({
  name: `${args[0]} ${name}`,
  args,
  ...extra,
});
const later = { defers: true };
const retro = (...rest: string[]): string[] => ["retro-check", ...rest];
const backlog = (...rest: string[]): string[] => ["backlog", ...rest];
const cases: Case[] = [
  // retro-check: the empty-ledger report
  c("empty", retro("--repo", "my-app")),
  c("glued repo", retro("--repo=my-app")),
  c("dots, case and underscores", retro("--repo", "Org.My_App-2")),
  c("longest shown name", retro("--repo", "a".repeat(80))),
  c("repo named like the checkout", retro("--repo", "work")),
  c("repo named like a retro claim", retro("--repo", "unknown")),
  c("existing assets directory", retro("--repo", "my-app"), { emptyAssetsDir: true }),
  c("unrelated file in the assets directory", retro("--repo", "my-app"), {
    home: { "notes.txt": "x" },
  }),
  c("harness variables", retro("--repo", "my-app"), {
    env: { T3CODE_THREAD_ID: "t", CLAUDE_CONFIG_DIR: "/x", XDG_CACHE_HOME: "/y", LANG: "C" },
  }),
  c("assets override", retro("--repo", "my-app"), { assetsEnv: "elsewhere/assets.yaml" }),
  c("linked home", retro("--repo", "my-app"), { linkedHome: true }),
  c("claim with no active retro", retro("--repo", "my-app", "--claim", "abc")),
  c("claim before repo", retro("--claim=abc", "--repo", "my-app")),
  // retro-check: usage errors and refusals
  c("needs a repo", retro()),
  c("needs a repo with a claim", retro("--claim", "abc")),
  c("signature without dispatch", retro("--repo", "r", "--signature", "k:s:r")),
  c("rows without file", retro("--repo", "r", "--rows", "1,2")),
  c("issue without file", retro("--repo", "r", "--issue", "#4")),
  c("release without file", retro("--repo", "r", "--release")),
  c("severity without file", retro("--repo", "r", "--severity", "P1")),
  c("severity on a release", retro("--repo", "r", "--file", "g", "--severity", "P1", "--release")),
  c(
    "severity on an issue",
    retro("--repo", "r", "--file", "g", "--severity", "P2", "--issue", "#4"),
  ),
  c("head without landing lane", retro("--repo", "r", "--head", "abc")),
  c("base without dispatch", retro("--repo", "r", "--base", "main")),
  c("target repo without upstream", retro("--repo", "r", "--target-repo", "o/r")),
  c("upstream issue without upstream", retro("--repo", "r", "--upstream-issue", "u")),
  c("diff base without dispatch", retro("--repo", "r", "--diff-base", "main")),
  c("owner approval without dispatch", retro("--repo", "r", "--owner-approved", "ref")),
  c("owner approval refusal wins", retro("--repo", "r", "--owner-approved", "x", "--head", "h")),
  c("severity refusal wins over head", retro("--repo", "r", "--severity", "P0", "--head", "h")),
  // retro-check: writes or full logic
  c("dispatch", retro("--repo", "r", "--dispatch", "item"), later),
  c(
    "dispatch with signature",
    retro("--repo", "r", "--dispatch", "i", "--signature", "k:s:r"),
    later,
  ),
  c(
    "owner approval with dispatch",
    retro("--repo", "r", "--dispatch", "i", "--owner-approved", "x"),
    later,
  ),
  c("file reservation", retro("--repo", "r", "--file", "g", "--claim", "c", "--rows", "1"), later),
  c("file with severity", retro("--repo", "r", "--file", "g", "--severity", "P1"), later),
  c("file release", retro("--repo", "r", "--file", "g", "--claim", "c", "--release"), later),
  c("landing lane", retro("--repo", "r", "--landing-lane", "docs"), later),
  c("upstream", retro("--repo", "r", "--upstream", "#1", "--claim", "c"), later),
  c("full", retro("--repo", "r", "--full"), later),
  c("paths", retro("--repo", "r", "--paths", "a"), later),
  c("new path", retro("--repo", "r", "--new-path", "a"), later),
  c("issue body", retro("--repo", "r", "--issue-body", "f"), later),
  c("repo dir", retro("--repo", "r", "--repo-dir", "."), later),
  c("ledger flag", retro("--repo", "r", "--ledger", "l.jsonl"), later),
  c("assets flag", retro("--repo", "r", "--assets", "a.yaml"), later),
  c("now flag", retro("--repo", "r", "--now", "2026-01-01T00:00:00+00:00"), later),
  c("closed issue", retro("--repo", "r", "--closed-issue", "#1"), later),
  c("help", retro("--help")),
  c("abbreviated flag", retro("--rep", "r"), later),
  c("repeated flag", retro("--repo", "r", "--repo", "s"), later),
  c("positional", retro("--repo", "r", "extra"), later),
  c("empty repo", retro("--repo", ""), later),
  c("padded repo", retro("--repo", " r"), later),
  c("dash repo", retro("--repo", "-r"), later),
  c("non-ASCII repo", retro("--repo", "é"), later),
  c("repo path", retro("--repo", "owner/name"), later),
  c("dot repo", retro("--repo", ".."), later),
  c("long repo", retro("--repo", "a".repeat(81)), later),
  c("bad severity choice", retro("--repo", "r", "--severity", "P9"), later),
  c("exclusive modes", retro("--repo", "r", "--dispatch", "i", "--file", "g"), later),
  c("exclusive filing", retro("--repo", "r", "--rows", "1", "--release"), later),
  c("switch with a value", retro("--repo", "r", "--release=1"), later),
  // retro-check: any state the oracle would read
  c("ledger present", retro("--repo", "r"), { home: { "ledger.jsonl": "" }, ...later }),
  c("ledger segment present", retro("--repo", "r"), { home: { "ledger.jsonl.1": "" }, ...later }),
  c("plans present", retro("--repo", "r"), { home: { "plans/p.md": "x" }, ...later }),
  c("assets present", retro("--repo", "r"), {
    home: { "assets.yaml": "providers: []\n" },
    ...later,
  }),
  c("broken assets link", retro("--repo", "r"), {
    links: { home: { "assets.yaml": "missing.yaml" } },
    ...later,
  }),
  c("assets under a file", retro("--repo", "r"), {
    files: { f: "" },
    assetsEnv: "work/f/assets.yaml",
    ...later,
  }),
  c("assets directory is a file", retro("--repo", "r"), {
    files: { "../home/.config": "x" },
    ...later,
  }),
  c("checkout policy", retro("--repo", "work"), {
    files: { "AGENTS.md": "## Orchestration\n" },
    ...later,
  }),
  c("dotted policy", retro("--repo", "r"), {
    files: { ".agents/orchestration.md": "Retro: off\n" },
    ...later,
  }),
  c("broken policy link", retro("--repo", "r"), {
    links: { work: { "AGENTS.md": "missing.md" } },
    ...later,
  }),
  c("policy under a file", retro("--repo", "r"), { files: { ".agents": "x" }, ...later }),
  c("git directory", retro("--repo", "r"), {
    files: { ".git/HEAD": "ref: refs/heads/main\n" },
    ...later,
  }),
  c("git link", retro("--repo", "r"), { links: { work: { ".git": "nowhere" } }, ...later }),
  c("bare repository", retro("--repo", "r"), {
    files: { HEAD: "ref: refs/heads/main\n" },
    ...later,
  }),
  c("git variable", retro("--repo", "r"), { env: { GIT_DIR: "/x" }, ...later }),
  c("engine variable", retro("--repo", "r"), { env: { AO_ENGINE: "node" }, ...later }),
  c("orchestration variable", retro("--repo", "r"), {
    env: { AGENT_ORCHESTRATION_HARNESS: "codex" },
    ...later,
  }),
  // backlog
  c("empty", backlog("--repo", "my-app")),
  c("glued repo", backlog("--repo=my-app")),
  c("dots, case and underscores", backlog("--repo", "Org.My_App-2")),
  c("existing assets directory", backlog("--repo", "my-app"), { emptyAssetsDir: true }),
  c("harness variables", backlog("--repo", "my-app"), {
    env: { T3CODE_THREAD_ID: "t", CODEX_HOME: "/x", XDG_STATE_HOME: "/y" },
  }),
  c("needs a repo", backlog()),
  c("needs a repo with a plan", backlog("--plan", "roadmap")),
  c("missing plan", backlog("--repo", "my-app", "--plan", "roadmap")),
  c("missing plan with a suffix", backlog("--repo", "my-app", "--plan", "roadmap.md")),
  c("missing plan glued", backlog("--plan=road-map_2", "--repo=my-app")),
  c("missing plan in an existing assets directory", backlog("--repo", "r", "--plan", "p"), {
    emptyAssetsDir: true,
  }),
  c("missing plan under an assets override", backlog("--repo", "r", "--plan", "p"), {
    assetsEnv: "elsewhere/assets.yaml",
  }),
  c("missing plan through a linked home", backlog("--repo", "r", "--plan", "p"), {
    linkedHome: true,
  }),
  c("missing plan under an odd directory name", backlog("--repo", "r", "--plan", "p"), {
    workName: "it's work",
    assetsEnv: "it's/assets.yaml",
  }),
  c("plan named like a plans file in the checkout", backlog("--repo", "r", "--plan", "p"), {
    files: { "other.md": "x" },
  }),
  c("plan file next to the checkout", backlog("--repo", "r", "--plan", "p"), {
    files: { p: "x" },
    ...later,
  }),
  c("plan link next to the checkout", backlog("--repo", "r", "--plan", "p"), {
    links: { work: { p: "nowhere" } },
    ...later,
  }),
  c("plans present", backlog("--repo", "r", "--plan", "p"), {
    home: { "plans/p.md": "x" },
    ...later,
  }),
  c("plans present without a plan", backlog("--repo", "r"), {
    home: { "plans/p.md": "x" },
    ...later,
  }),
  c("ledger present", backlog("--repo", "r"), { home: { "ledger.jsonl": "" }, ...later }),
  c("assets present", backlog("--repo", "r"), {
    home: { "assets.yaml": "providers: []\n" },
    ...later,
  }),
  c("plan path", backlog("--repo", "r", "--plan", "dir/p.md"), later),
  c("plan with a dot", backlog("--repo", "r", "--plan", "a.b"), later),
  c("home plan", backlog("--repo", "r", "--plan", "~p"), later),
  c("plan with a space", backlog("--repo", "r", "--plan", "a b"), later),
  c("repo dir", backlog("--repo", "r", "--repo-dir", "."), later),
  c("ledger flag", backlog("--repo", "r", "--ledger", "l"), later),
  c("plans dir", backlog("--repo", "r", "--plans-dir", "p"), later),
  c("assets flag", backlog("--repo", "r", "--assets", "a"), later),
  c("full", backlog("--repo", "r", "--full"), later),
  c("json", backlog("--repo", "r", "--json"), later),
  c("help", backlog("--help"), later),
  c("abbreviated flag", backlog("--re", "r"), later),
  c("repeated flag", backlog("--repo", "r", "--repo", "s"), later),
  c("repeated plan", backlog("--repo", "r", "--plan", "a", "--plan", "b"), later),
  c("positional", backlog("--repo", "r", "extra"), later),
  c("empty repo", backlog("--repo", ""), later),
  c("repo path", backlog("--repo", "owner/name"), later),
  c("non-ASCII repo", backlog("--repo", "é"), later),
  c("non-ASCII plan", backlog("--repo", "r", "--plan", "é"), later),
  c("git directory", backlog("--repo", "r"), { files: { ".git/HEAD": "x" }, ...later }),
  c("checkout policy", backlog("--repo", "r"), { files: { "AGENTS.md": "x" }, ...later }),
  c("engine variable", backlog("--repo", "r"), { env: { AO_NATIVE: "0" }, ...later }),
  // other commands
  c("unknown command", ["history"], later),
];

type Snapshot = Record<string, string>;

/** Every entry below `dir` with its type and content, so a stray write or a changed link shows. */
function snapshot(dir: string, into: Snapshot = {}, base = dir): Snapshot {
  for (const name of readdirSync(dir).sort()) {
    const path = join(dir, name);
    const key = path.slice(base.length);
    const info = lstatSync(path);
    if (info.isSymbolicLink()) into[key] = `link ${readlinkSync(path)}`;
    else if (info.isDirectory()) {
      into[key] = "dir";
      snapshot(path, into, base);
    } else into[key] = `file ${readFileSync(path, "utf8")}`;
  }
  return into;
}

function build(spec: Case): {
  top: string;
  work: string;
  assets: string;
  env: Record<string, string>;
} {
  const top = mkdtempSync(join(tmpdir(), "retro-parity-"));
  const real = join(top, "home");
  const home = spec.linkedHome === true ? join(top, "linked") : real;
  mkdirSync(real);
  if (spec.linkedHome === true) symlinkSync(real, home);
  const work = join(top, spec.workName ?? "work");
  mkdirSync(work);
  const dir = join(real, ".config", "agent-orchestration");
  if (spec.emptyAssetsDir === true || spec.home !== undefined || spec.links?.home !== undefined)
    mkdirSync(dir, { recursive: true });
  const put = (base: string, files: Record<string, string>): void => {
    for (const [name, text] of Object.entries(files)) {
      mkdirSync(dirname(join(base, name)), { recursive: true });
      writeFileSync(join(base, name), text);
    }
  };
  put(dir, spec.home ?? {});
  put(work, spec.files ?? {});
  for (const [base, links] of [
    [dir, spec.links?.home],
    [work, spec.links?.work],
  ] as const)
    for (const [name, target] of Object.entries(links ?? {})) symlinkSync(target, join(base, name));
  const env: Record<string, string> = { PATH: process.env.PATH ?? "", HOME: home, ...spec.env };
  const assetsOverride = spec.assetsEnv === undefined ? undefined : join(top, spec.assetsEnv);
  if (assetsOverride !== undefined) env.AGENT_ORCHESTRATION_ASSETS = assetsOverride;
  return {
    top,
    work,
    assets: assetsOverride ?? join(home, ".config", "agent-orchestration", "assets.yaml"),
    env,
  };
}

for (const spec of cases) {
  await test(`${spec.defers === true ? "defers" : "matches"}: ${spec.name} ${spec.args.slice(1).join(" ")}`, () => {
    const box = build(spec);
    try {
      const before = snapshot(box.top);
      const [command = "", ...argv] = spec.args;
      const mine = guardDefer(spec.args, () =>
        runRetroCommand(command, argv, {
          cwd: box.work,
          assetsPath: box.assets,
          env: box.env,
        }),
      );
      assert.deepEqual(snapshot(box.top), before, "the port wrote to the sandbox");
      if (spec.defers === true) {
        assert.equal(mine.status, "defer", JSON.stringify(mine));
        return;
      }
      assert.equal(mine.status, "handled", JSON.stringify(mine));
      const real = spawnSync(orch.file, [...orch.lead, ...spec.args], {
        cwd: box.work,
        env: box.env,
        encoding: "utf8",
        timeout: 60_000,
      });
      assert.equal(real.error, undefined);
      assert.deepEqual(snapshot(box.top), before, "the oracle wrote to the sandbox");
      assert.deepEqual(
        { exitCode: mine.exitCode, stdout: mine.stdout, stderr: mine.stderr },
        { exitCode: real.status, stdout: real.stdout, stderr: real.stderr },
      );
    } finally {
      rmSync(box.top, { recursive: true, force: true });
    }
  });
}

await test("the commands are the two retro commands", () => {
  assert.deepEqual([...RETRO_COMMANDS], ["retro-check", "backlog"]);
});
