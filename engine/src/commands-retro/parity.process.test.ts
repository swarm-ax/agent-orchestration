import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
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
import collision from "../backlog/fixtures/collision.json" with { type: "json" };
import { pythonRegex } from "../parity/regex.ts";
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
  oracleStderr?: RegExp;
  oracleStdout?: RegExp;
  git?: "ordinary" | "worktree";
  unreadablePolicy?: boolean;
};

const c = (name: string, args: string[], extra: Partial<Case> = {}): Case => ({
  name: `${args[0]} ${name}`,
  args,
  ...extra,
});
const later = { defers: true };
const retro = (...rest: string[]): string[] => ["retro-check", ...rest];
const backlog = (...rest: string[]): string[] => ["backlog", ...rest];
const at = collision.now;
const query = (...rest: string[]) => backlog("--repo", "widget", "--now", at, ...rest);
const rowText = (rows: readonly unknown[], sep = "\n") =>
  rows.map((row) => JSON.stringify(row) + sep).join("");
const cacheText = (entries: Record<string, unknown>) =>
  JSON.stringify({ "example/widget": entries });
const open = { state: "open", ts: at };
const friction = (issue: string, extra: Record<string, unknown> = {}) => ({
  event: "friction",
  repo: "widget",
  ts: "2026-12-25T12:00:00Z",
  issue,
  ...extra,
});
const priority = (body: string) => `## Orchestration\n- Priority: ${body}\n`;
const recurrenceHome = {
  "ledger.jsonl": rowText([friction("#8")]),
  ".forge-states.json": cacheText({ "8": { ...open, priority_fields: { Recurs: "by-design" } } }),
};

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
  c(
    "owner approval placeholder evidence",
    retro("--repo", "r", "--dispatch", "i", "--owner-approved", "evidence"),
  ),
  c(
    "owner approval placeholder case-insensitive",
    retro("--repo", "r", "--dispatch", "i", "--owner-approved", "Evidence-Ref"),
  ),
  c(
    "owner approval invalid URL with query",
    retro("--repo", "r", "--dispatch", "i", "--owner-approved", "https://example.com/a?x=1"),
  ),
  c(
    "owner approval invalid URL with fragment",
    retro("--repo", "r", "--dispatch", "i", "--owner-approved", "https://example.com/a#frag"),
  ),
  c(
    "owner approval invalid URL with credentials",
    retro("--repo", "r", "--dispatch", "i", "--owner-approved", "https://user@example.com/a"),
  ),
  c(
    "owner approval over 256 chars",
    retro("--repo", "r", "--dispatch", "i", "--owner-approved", "a".repeat(257)),
  ),
  c(
    "owner approval valid URL with dispatch",
    retro("--repo", "r", "--dispatch", "i", "--owner-approved", "https://example.com/approval/1"),
    later,
  ),
  c("file reservation", retro("--repo", "r", "--file", "g", "--claim", "c", "--rows", "1"), later),
  c("file with severity", retro("--repo", "r", "--file", "g", "--severity", "P1"), later),
  c("file release", retro("--repo", "r", "--file", "g", "--claim", "c", "--release"), later),
  c("landing lane", retro("--repo", "r", "--landing-lane", "docs")),
  c("upstream", retro("--repo", "r", "--upstream", "#1", "--claim", "c"), later),
  c("upstream without claim", retro("--repo", "r", "--upstream", "#1")),
  c(
    "upstream with paths",
    retro("--repo", "r", "--upstream", "#1", "--claim", "c", "--paths", "a"),
  ),
  c(
    "upstream with issue",
    retro("--repo", "r", "--upstream", "#1", "--claim", "c", "--issue", "#2"),
  ),
  c("upstream with rows", retro("--repo", "r", "--upstream", "#1", "--claim", "c", "--rows", "1")),
  c("upstream with release", retro("--repo", "r", "--upstream", "#1", "--claim", "c", "--release")),
  c(
    "upstream with signature",
    retro("--repo", "r", "--upstream", "#1", "--claim", "c", "--signature", "k:s:r"),
  ),
  c(
    "upstream with issue body",
    retro("--repo", "r", "--upstream", "#1", "--claim", "c", "--issue-body", "f.md"),
    later,
  ),
  c(
    "upstream exclusive with dispatch",
    retro("--repo", "r", "--upstream", "#1", "--dispatch", "i"),
  ),
  c("upstream exclusive with file", retro("--repo", "r", "--upstream", "#1", "--file", "g")),
  c("full", retro("--repo", "r", "--full")),
  c("full repeated", retro("--repo", "r", "--full", "--full")),
  c("full without repo", retro("--full")),
  c("paths", retro("--repo", "r", "--paths", "a")),
  c("separator before paths", retro("--repo", "r", "--", "--paths", "a")),
  c("paths empty", retro("--repo", "r", "--paths")),
  c("paths multiple", retro("--repo", "r", "--paths", "a", "b")),
  c("paths before repo flag", retro("--repo", "r", "--paths", "--repo", "r")),
  c("paths glued", retro("--repo", "r", "--paths=a")),
  c("paths glued empty", retro("--repo", "r", "--paths=")),
  c("paths empty value", retro("--repo", "r", "--paths", "")),
  c("paths glued after repo flag", retro("--repo", "--paths=x", "r")),
  c("paths glued after claim flag", retro("--repo", "r", "--claim", "--paths=x", "c")),
  c("paths without repo", retro("--paths", "a")),
  c("paths with dispatch", retro("--repo", "r", "--dispatch", "i", "--paths", "a"), later),
  c(
    "owner approval refusal wins over paths",
    retro("--repo", "r", "--owner-approved", "x", "--paths", "a"),
  ),
  c("new path refusal wins over paths", retro("--repo", "r", "--new-path", "a", "--paths", "b")),
  c("new path", retro("--repo", "r", "--new-path", "a")),
  c("new path repeated", retro("--repo", "r", "--new-path", "a", "--new-path", "b")),
  c("deleted path", retro("--repo", "r", "--deleted-path", "a")),
  c("deleted path repeated", retro("--repo", "r", "--deleted-path", "a", "--deleted-path", "b")),
  c(
    "new path refusal wins over issue body",
    retro("--repo", "r", "--new-path", "a", "--issue-body", "f.md"),
  ),
  c(
    "target repo refusal wins over new path",
    retro("--repo", "r", "--target-repo", "o/r", "--new-path", "a"),
  ),
  c("dispatch with new path", retro("--repo", "r", "--dispatch", "i", "--new-path", "a"), later),
  c(
    "dispatch with deleted path",
    retro("--repo", "r", "--dispatch", "i", "--deleted-path", "a"),
    later,
  ),
  c("issue body", retro("--repo", "r", "--issue-body", "f")),
  c("issue body repeated", retro("--repo", "r", "--issue-body", "f.md", "--issue-body", "g.md")),
  c(
    "owner approval refusal wins over issue body",
    retro("--repo", "r", "--owner-approved", "x", "--issue-body", "f.md"),
  ),
  c(
    "diff base refusal wins over issue body",
    retro("--repo", "r", "--diff-base", "main", "--issue-body", "f.md"),
  ),
  c(
    "dispatch with issue body",
    retro("--repo", "r", "--dispatch", "i", "--issue-body", "f"),
    later,
  ),
  c("dispatch repeated", retro("--repo", "r", "--dispatch", "i1", "--dispatch", "i2"), later),
  c("repo dir", retro("--repo", "r", "--repo-dir", ".")),
  c("repo dir missing", retro("--repo", "r", "--repo-dir", "missing")),
  c("repo dir file", retro("--repo", "r", "--repo-dir", "f"), { files: { f: "" } }),
  c("repo dir broken symlink", retro("--repo", "r", "--repo-dir", "link"), {
    links: { work: { link: "nowhere" } },
  }),
  c("repo dir symlink to dir", retro("--repo", "r", "--repo-dir", "link"), {
    files: { "empty/keep.txt": "" },
    links: { work: { link: "empty" } },
    ...later,
  }),
  c("repo dir empty subdir", retro("--repo", "r", "--repo-dir", "empty"), {
    files: { "empty/keep.txt": "" },
  }),
  c("repo dir subdir with policy", retro("--repo", "r", "--repo-dir", "sub"), {
    files: { "sub/AGENTS.md": "## Orchestration\n" },
    ...later,
  }),
  c("repo dir parent of missing", retro("--repo", "r", "--repo-dir", "missing/.."), later),
  c("repo dir symlink parent traversal", retro("--repo", "r", "--repo-dir", "ld/../empty"), {
    files: { "deep/sub/keep.txt": "", "empty/keep.txt": "" },
    links: { work: { ld: "deep/sub" } },
    ...later,
  }),
  c("repo dir intermediate symlink to checkout", retro("--repo", "r", "--repo-dir", "lsub/x"), {
    files: { "other/x/AGENTS.md": "## Orchestration\n- Retro: invalid\n" },
    links: { work: { lsub: "other" } },
    ...later,
  }),
  c("repo dir tilde", retro("--repo", "r", "--repo-dir", "~repo"), later),
  c(
    "repo dir missing with signature",
    retro("--repo", "r", "--repo-dir", "missing", "--signature", "s"),
  ),
  c(
    "repo dir missing with issue body",
    retro("--repo", "r", "--repo-dir", "missing", "--issue-body", "f.md"),
  ),
  c(
    "repo dir missing with dispatch",
    retro("--repo", "r", "--repo-dir", "missing", "--dispatch", "i"),
  ),
  c(
    "repo dir repeated ends missing",
    retro("--repo", "r", "--repo-dir", ".", "--repo-dir", "missing"),
  ),
  c("repo dir repeated ends dot", retro("--repo", "r", "--repo-dir", "missing", "--repo-dir", ".")),
  c("ledger flag", retro("--repo", "r", "--ledger", "l.jsonl")),
  c("ledger flag present", retro("--repo", "r", "--ledger", "l.jsonl"), {
    files: { "l.jsonl": "" },
    ...later,
  }),
  c("ledger flag segment present", retro("--repo", "r", "--ledger", "l.jsonl"), {
    files: { "l.jsonl.1": "" },
    ...later,
  }),
  c("ledger flag tilde", retro("--repo", "r", "--ledger", "~l.jsonl"), later),
  c("ledger flag parent segment", retro("--repo", "r", "--ledger", "link/../l.jsonl"), later),
  c("assets flag", retro("--repo", "r", "--assets", "a.yaml")),
  c("assets flag present", retro("--repo", "r", "--assets", "a.yaml"), {
    files: { "a.yaml": "providers: []\n" },
    ...later,
  }),
  c("assets flag tilde", retro("--repo", "r", "--assets", "~a.yaml"), later),
  c("plans dir flag", retro("--repo", "r", "--plans-dir", "p")),
  c("plans dir flag present", retro("--repo", "r", "--plans-dir", "p"), {
    files: { "p/plan.md": "x" },
    ...later,
  }),
  c("now flag", retro("--repo", "r", "--now", "2026-01-01T00:00:00+00:00")),
  c("now invalid fallback", retro("--repo", "r", "--now", "not-a-timestamp")),
  c(
    "now repeated",
    retro("--repo", "r", "--now", "2026-01-01T00:00:00Z", "--now", "2026-01-02T00:00:00Z"),
  ),
  c("now missing value", retro("--repo", "r", "--now")),
  c("full with value", retro("--repo", "r", "--full=1")),
  c("unknown flag", retro("--repo", "r", "--unknown-flag")),
  c("closed issue", retro("--repo", "r", "--closed-issue", "#1")),
  c("closed issue repeated", retro("--repo", "r", "--closed-issue", "#1", "--closed-issue", "#2")),
  c("help", retro("--help")),
  c("abbreviated flag", retro("--rep", "r")),
  c("repeated flag", retro("--repo", "r", "--repo", "s")),
  c("repo normalised then plain", retro("--repo", "owner/name", "--repo", "s")),
  c("repo plain then normalised", retro("--repo", "r", "--repo", "owner/name")),
  c("release repeated", retro("--repo", "r", "--release", "--release")),
  c("severity repeated", retro("--repo", "r", "--severity", "P1", "--severity", "P2")),
  c("head repeated", retro("--repo", "r", "--head", "a", "--head", "b")),
  c("claim repeated", retro("--repo", "r", "--claim", "c1", "--claim", "c2")),
  c("positional", retro("--repo", "r", "extra")),
  c("empty repo", retro("--repo", ""), later),
  c("padded repo", retro("--repo", " r"), later),
  c("dash repo", retro("--repo", "-r")),
  c("non-ASCII repo", retro("--repo", "é"), later),
  c("repo path", retro("--repo", "owner/name")),
  c("dot repo", retro("--repo", "..")),
  c("long repo", retro("--repo", "a".repeat(81))),
  c("bad severity choice", retro("--repo", "r", "--severity", "P9")),
  c("exclusive modes", retro("--repo", "r", "--dispatch", "i", "--file", "g")),
  c("exclusive filing", retro("--repo", "r", "--rows", "1", "--release")),
  c("switch with a value", retro("--repo", "r", "--release=1")),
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
  c("ledger variable", retro("--repo", "r"), { env: { AO_NO_DAEMON: "1" }, ...later }),
  c("unread variables", retro("--repo", "r"), {
    env: { ORCH_BIN: "/nonexistent/orch", AO_CMD_GUARD: "1", GIT_PAGER: "x", AO_NATIVE: "0" },
  }),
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
  c("missing plan", backlog("--repo", "my-app", "--plan", "roadmap"), {
    oracleStdout: pythonRegex("action: restore access to plan"),
  }),
  c("missing plan with priority disabled", query("--plan", "p"), {
    home: { "assets.yaml": "preferences: {priority: {enabled: false}}\n" },
    oracleStdout: pythonRegex("unable to read backlog evidence"),
  }),
  c("missing plan glued", backlog("--plan=road-map_2", "--repo=my-app")),
  c("plan file next to the checkout", backlog("--repo", "r", "--plan", "p"), {
    files: { p: "x" },
  }),
  c("plan link next to the checkout", backlog("--repo", "r", "--plan", "p"), {
    links: { work: { p: "nowhere" } },
    ...later,
  }),
  c("plans present", backlog("--repo", "r", "--plan", "p"), {
    home: { "plans/p.md": "x" },
  }),
  c("plans present without a plan", backlog("--repo", "r"), {
    home: { "plans/p.md": "x" },
  }),
  c("ledger present", backlog("--repo", "r"), { home: { "ledger.jsonl": "" } }),
  c("assets present", backlog("--repo", "r"), {
    home: { "assets.yaml": "providers: []\n" },
  }),
  c("plan path", backlog("--repo", "r", "--plan", "dir/p.md")),
  c("plan with a dot", backlog("--repo", "r", "--plan", "a.b")),
  c("home plan", backlog("--repo", "r", "--plan", "~p"), later),
  c("plan with a space", backlog("--repo", "r", "--plan", "a b")),
  c("repo dir", backlog("--repo", "r", "--repo-dir", ".")),
  c("ledger flag", backlog("--repo", "r", "--ledger", "l")),
  c("plans dir", backlog("--repo", "r", "--plans-dir", "p")),
  c("assets flag", backlog("--repo", "r", "--assets", "a")),
  c("full", backlog("--repo", "r", "--full")),
  c("json", backlog("--repo", "r", "--json"), later),
  c("help", backlog("--help")),
  c("abbreviated flag", backlog("--re", "r"), later),
  c("repeated flag", backlog("--repo", "r", "--repo", "s")),
  c("repeated plan", backlog("--repo", "r", "--plan", "a", "--plan", "b"), {
    oracleStdout: pythonRegex("restore access to plan .*b\\.md"),
  }),
  c("repeated full", backlog("--repo", "r", "--full", "--full")),
  c(
    "repeated now",
    backlog("--repo", "r", "--now", "2026-01-01T00:00:00Z", "--now", "2026-01-02T00:00:00Z"),
  ),
  c("repeated repo dir", backlog("--repo", "r", "--repo-dir", "a", "--repo-dir", ".")),
  c("repeated ledger", backlog("--repo", "r", "--ledger", "l1", "--ledger", "l2")),
  c("repeated plans dir", backlog("--repo", "r", "--plans-dir", "p1", "--plans-dir", "p2")),
  c("repeated assets", backlog("--repo", "r", "--assets", "a1", "--assets", "a2")),
  c("positional", backlog("--repo", "r", "extra"), later),
  c("empty repo", backlog("--repo", ""), later),
  c("repo path", backlog("--repo", "owner/name")),
  c("non-ASCII repo", backlog("--repo", "é"), later),
  c("missing UTF-8 plan", backlog("--repo", "r", "--plan", "é"), {
    env: { LANG: "C.UTF-8" },
    oracleStdout: pythonRegex("restore access to plan .*é\\.md"),
  }),
  c("invalid Git directory", backlog("--repo", "r"), { files: { ".git/HEAD": "x" } }),
  c("checkout policy", backlog("--repo", "r"), { files: { "AGENTS.md": "x" } }),
  c("ledger variable", backlog("--repo", "r"), { env: { AO_LEDGER_INDEX: "0" }, ...later }),
  c("unread variables", backlog("--repo", "r"), {
    env: { ORCH_BIN: "/nonexistent/orch", AO_CMD_GUARD: "1", GIT_PAGER: "x", AO_NATIVE: "0" },
  }),
  c("plans path is unreadable", backlog("--repo", "r", "--plans-dir", "file"), {
    files: { file: "" },
    ...later,
  }),
  ...collision.cases.map(({ rows }, i) =>
    c(`collision order ${i + 1}`, backlog("--repo", "widget", "--now", collision.now), {
      home: {
        "ledger.jsonl": rows.map((row) => JSON.stringify(row) + "\n").join(""),
        ".forge-states.json": JSON.stringify(collision.cache),
      },
    }),
  ),
  ...["6", "6.0", "9007199254740993"].map((threshold) =>
    c(`raw threshold ${threshold}`, backlog("--repo", "widget", "--now", collision.now), {
      home: {
        ...recurrenceHome,
        "assets.yaml": `preferences: {backlog: {auto_signal_threshold: ${threshold}}}\n`,
      },
      defers: threshold === "9007199254740993",
    }),
  ),
  c("unknown backlog configuration", backlog("--repo", "widget", "--now", collision.now), {
    home: { "assets.yaml": "preferences: {backlog: {unknown_synthetic_key: 6}}\n" },
    ...later,
  }),
  c("deeply nested extension", backlog("--repo", "widget", "--now", collision.now), {
    home: {
      "assets.yaml":
        "preferences: {backlog: {auto_signal_threshold: 6}}\nextension: " +
        "[".repeat(1000) +
        "0" +
        "]".repeat(1000) +
        "\n",
    },
    oracleStderr: pythonRegex("RecursionError"),
    ...later,
  }),
  ...["old-widget", "example/widget"].map((repo) =>
    c(`two cached identities and one closure for ${repo}`, backlog("--repo", repo, "--now", at), {
      home: {
        "assets.yaml": "preferences: {ledger: {repo_aliases: {old-widget: widget}}}\n",
        "ledger.jsonl": rowText(collision.cases[1]?.rows ?? []),
        ".forge-states.json": JSON.stringify({
          ...collision.cache,
          "other/widget": { "8": { state: "closed", ts: at } },
        }),
      },
    }),
  ),
  c(
    "rotated ledger with historical issue and PR references, gate evidence and a future row",
    query("--assets", "config.yaml", "--ledger", "events", "--plans-dir", "empty"),
    {
      oracleStdout: pythonRegex("last seen 2026-12-25T07:00:00.000001-05:00"),
      files: {
        "config.yaml": "preferences: {backlog: {half_life_days: 8}}\n",
        ".forge-states.json": cacheText({
          "8": { ...open, signatures: ["hold:land-check:build"] },
          "9": { ...open, ts: "2026-12-26T12:00:00.000001Z" },
          "11": { state: "closed", ts: "2026-12-26T12:00:00.000001Z" },
        }),
        "events.archive-0000000000000001": rowText(
          [
            friction("https:-github.com-example-widget-issues-8", {
              ref: "https:-github.com-example-widget-pull-27",
              signature: "hold:land-check:build",
              ts: "2026-12-25T07:00:00.000001-05:00",
            }),
            { event: "complete", repo: "widget", ts: at, ref: "unlinked", outcome: "failed" },
          ],
          "\r",
        ),
        events: rowText([
          { event: "gate", repo: "widget", ts: at, gate: "land-check", ref: "example/widget#27" },
          friction("#8", { ts: "2026-12-26T12:00:00.000001Z" }),
          friction("example/widget#9"),
          friction("example/widget#11"),
        ]),
      },
    },
  ),
  ...(["ordinary", "worktree"] as const).map((git) =>
    c(`priority scoped by ${git} checkout Git`, query("--repo-dir", "."), {
      git,
      files: { "AGENTS.md": priority('{"default_reach":"skill","skill_reach":4}') },
      home: recurrenceHome,
      oracleStdout: pythonRegex("skill reach"),
    }),
  ),
  c(
    "qualified target with different policy repository",
    backlog("--repo", "example/widget", "--now", at),
    {
      git: "ordinary",
      files: { "AGENTS.md": priority('{"default_reach":"skill"}') + "- Repo-name: foreign\n" },
      home: { ...recurrenceHome, ".forge-states.json": cacheText({ "8": open }) },
    },
  ),
  c("unreadable policy", query(), {
    files: { "AGENTS.md": priority('{"enabled":false}') },
    unreadablePolicy: true,
    ...later,
  }),
  c("unknown project Priority key", query(), {
    files: { "AGENTS.md": priority('{"enabled":true,"synthetic":1}') },
    ...later,
  }),
  c("invalid threshold ordering uses legacy notes", query(), {
    home: {
      "assets.yaml": "preferences: {priority: {thresholds: {P0: 4, P1: 10}}}\n",
      "ledger.jsonl": rowText([friction("other/widget#8"), friction("#9")]),
    },
    oracleStdout: pythonRegex("board --reconcile --forge-repo other/widget"),
  }),
  ...[false, true].map((full) =>
    c(
      `ranking cap and long legacy note, full=${full}`,
      query("--ledger", "events", "--assets", "assets.yaml", ...(full ? ["--full"] : [])),
      {
        files: {
          "assets.yaml": "preferences: {priority: {enabled: false}}\n",
          ".forge-states.json": cacheText(
            Object.fromEntries(Array.from({ length: 12 }, (_, i) => [String(i + 1), open])),
          ),
          events: rowText([
            ...Array.from({ length: 12 }, (_, i) => friction(`#${i + 1}`)),
            friction(`${"a".repeat(300)}/widget#18`),
          ]),
        },
      },
    ),
  ),
  c("old signal with quiet marker", query(), {
    home: {
      ".forge-states.json": cacheText({ "8": { ...open, created_at: "2026-12-01T12:00:00Z" } }),
      "ledger.jsonl": rowText([friction("#8", { ts: "2026-12-10T12:00:00Z" })]),
    },
    oracleStdout: pythonRegex("#8: quiet"),
  }),
  c("ordered ledger sidecar", query(), {
    home: { "ledger.jsonl": "", "ledger.jsonl.order": "" },
    ...later,
  }),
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
    } else
      into[key] = (info.mode & 0o444) === 0 ? "unreadable" : `file ${readFileSync(path, "utf8")}`;
  }
  return into;
}

function checkoutFixture(
  main: string,
  env: Record<string, string>,
  mode: NonNullable<Case["git"]>,
) {
  let work = main;
  const git = (...args: string[]) => {
    const result = spawnSync("git", args, { cwd: work, env, encoding: "utf8", timeout: 5000 });
    assert.equal(result.status, 0, result.stderr);
  };
  const setupEnv: NodeJS.ProcessEnv = {
    ...env,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
  };
  delete setupEnv["GIT_DIR"];
  delete setupEnv["GIT_WORK_TREE"];
  delete setupEnv["GIT_COMMON_DIR"];
  delete setupEnv["GIT_INDEX_FILE"];
  assert.equal(
    spawnSync(
      "git",
      ["-c", "maintenance.auto=false", "-c", "gc.auto=0", "init", "-q", "--template=", work],
      { env: setupEnv, encoding: "utf8" },
    ).status,
    0,
  );
  assert.equal(
    spawnSync("git", ["-C", work, "config", "--local", "maintenance.auto", "false"], {
      env: setupEnv,
      encoding: "utf8",
    }).status,
    0,
  );
  assert.equal(
    spawnSync("git", ["-C", work, "config", "--local", "gc.auto", "0"], {
      env: setupEnv,
      encoding: "utf8",
    }).status,
    0,
  );
  git("config", "branch.main.worktree", "ordinary branch setting");
  git(
    "remote",
    "add",
    "origin",
    mode === "ordinary"
      ? "https://github.com/example/widget.git"
      : "https://github.com/foreign/widget.git",
  );
  if (mode === "ordinary") return work;
  git(
    "-c",
    "user.name=Fixture",
    "-c",
    "user.email=fixture@example.invalid",
    "commit",
    "-q",
    "--allow-empty",
    "-m",
    "Synthetic fixture",
  );
  git("config", "extensions.worktreeConfig", "true");
  const side = join(dirname(work), "linked-checkout");
  git("worktree", "add", "-q", "-b", "fixture-side", side);
  work = side;
  git(
    "config",
    "--worktree",
    "url.https://github.com/example/widget.git.insteadOf",
    "https://github.com/foreign/widget.git",
  );
  return work;
}

function writeCaseFiles(spec: Case, work: string, dir: string) {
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
  let work = join(top, spec.workName ?? "work");
  mkdirSync(work);
  const bin = join(top, "bin");
  mkdirSync(bin);
  writeFileSync(join(bin, "gh"), `#!/bin/sh\ntouch "${top}/forge-called"\nexit 1\n`, {
    mode: 0o700,
  });
  const env: Record<string, string> = {
    PATH: `${bin}:${process.env.PATH ?? ""}`,
    HOME: home,
    ...spec.env,
  };
  if (spec.git !== undefined) work = checkoutFixture(work, env, spec.git);
  const dir = join(real, ".config", "agent-orchestration");
  if (spec.emptyAssetsDir === true || spec.home !== undefined || spec.links?.home !== undefined)
    mkdirSync(dir, { recursive: true });
  writeCaseFiles(spec, work, dir);
  if (spec.unreadablePolicy === true) chmodSync(join(work, "AGENTS.md"), 0);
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
      if (
        spec.defers === true &&
        spec.oracleStderr === undefined &&
        spec.oracleStdout === undefined
      ) {
        assert.equal(mine.status, "defer", JSON.stringify(mine));
        return;
      }
      const real = spawnSync(orch.file, [...orch.lead, ...spec.args], {
        cwd: box.work,
        env: { ...box.env, AO_LEDGER_CACHE: "0", _AO_HANDED_OFF: "1" },
        encoding: "utf8",
        timeout: 60_000,
      });
      assert.equal(real.error, undefined);
      assert.deepEqual(snapshot(box.top), before, "the oracle wrote to the sandbox");
      if (spec.oracleStdout !== undefined) assert.match(real.stdout, spec.oracleStdout);
      if (spec.oracleStderr !== undefined) assert.match(real.stderr, spec.oracleStderr);
      if (spec.defers === true) {
        assert.equal(mine.status, "defer", JSON.stringify(mine));
        return;
      }
      assert.equal(mine.status, "handled", JSON.stringify(mine));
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
