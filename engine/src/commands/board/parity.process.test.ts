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

import { runBoard, runSnapshot, runTick, type BoardCommandResult, type BoardEnv } from "./entry.ts";

// Differential parity: every case runs the real orch.py in a throwaway HOME and the TS port on the
// same files. `handled` cases must match stdout, stderr and exit code byte for byte and leave the
// whole sandbox (names, kinds, bytes, link targets) untouched in both runs; `defer` cases must
// hand over to Python (the port refuses to guess).
const root = new URL("../../../../", import.meta.url).pathname;
const oracle = process.env.ORCH_BIN ?? "";
const orch =
  oracle !== ""
    ? { file: oracle, lead: [] as string[] }
    : { file: "python3", lead: [join(root, "skills/agent-orchestration/scripts/orch.py")] };

type Command = "board" | "tick" | "snapshot";
type Case = {
  name: string;
  command: Command;
  args: string[];
  /** Files below the working directory. */
  files?: Record<string, string>;
  /** Files below HOME (the assets directory unless `assetsAt` or `defaultAssets` says otherwise). */
  home?: Record<string, string>;
  /** Symbolic links below the working directory: path -> target. */
  links?: Record<string, string>;
  /** Symbolic links below HOME: path -> target. */
  homeLinks?: Record<string, string>;
  /** FIFOs below the working directory. */
  fifos?: string[];
  /** Use `~/.config/agent-orchestration/assets.yaml` (no `AGENT_ORCHESTRATION_ASSETS`). */
  defaultAssets?: boolean;
  /** assets.yaml location relative to the sandbox root (default `home/assets.yaml`). */
  assetsAt?: string;
  defers?: boolean;
};

const make =
  (command: Command, label: string) =>
  (name: string, args: string[], extra: Partial<Case> = {}): Case => ({
    name: `${label} ${name}`,
    command,
    args,
    ...extra,
  });
const board = make("board", "board");
const tick = make("tick", "tick");
const snap = make("snapshot", "snapshot");

const emptyThreads = '{"threads": []}\n';
const emptyPage = '{"threads":[],"nextCursor":null,"total":0}';
const pad = (text: string, size: number): string => text + " ".repeat(size);
const longId = "x".repeat(200);

const cases: Case[] = [
  board("no arguments", []),
  board("owner conversation", ["--mine", "owner-1"]),
  board("owner conversation glued", ["--mine=owner-1"]),
  board("longest owner id", ["--mine", longId]),
  board("claim nudges", ["--nudge"]),
  board("missing plans folder", ["--plans-dir", "missing"]),
  board("missing plans folder glued", ["--plans-dir=missing"]),
  board("missing plans folder with a slash", ["--plans-dir", "missing/"]),
  board("missing plans folder below home", ["--plans-dir", "../home/nested/plans"]),
  board("missing plans folder is home's child", ["--plans-dir", "../home/plans/../other"]),
  board("default assets location", [], { defaultAssets: true }),
  board("assets outside home", [], { assetsAt: "work/elsewhere/assets.yaml" }),
  board("invalid owner id with a space", ["--mine", "two words"]),
  board("empty owner id", ["--mine="]),
  board("owner id with a comma", ["--mine", "a,b"]),
  board("owner id with a pipe", ["--mine", "a|b"]),
  board("owner id too long", ["--mine", longId + "x"]),
  board("all without models", ["--all"]),
  board("all beats the owner check", ["--all", "--mine", "two words"]),
  board("nudge and publish", ["--nudge", "--publish", "board.json"]),
  board("nudge and publish glued", ["--nudge", "--publish=board.json"]),
  board("owner check beats nudge and publish", [
    "--mine",
    "two words",
    "--nudge",
    "--publish",
    "board.json",
  ]),

  board("json", ["--json"], { defers: true }),
  board("full", ["--full"], { defers: true }),
  board("models", ["--models"], { defers: true }),
  board("version acknowledgement", ["--mine", "o", "--ack-version", "1.0.0"], { defers: true }),
  board("repo filter", ["--repo", "work"], { defers: true }),
  board("available", ["--available", "a:b"], { defers: true }),
  board("hidden now", ["--now", "2026-01-01T00:00:00Z"], { defers: true }),
  board("abbreviated flag", ["--min", "o"], { defers: true }),
  board("help", ["--help"], { defers: true }),
  board("short help", ["-h"], { defers: true }),
  board("positional", ["plan"], { defers: true }),
  board("repeated flag", ["--mine", "a", "--mine", "b"], { defers: true }),
  board("non-ASCII owner id", ["--mine", "caf\u00e9"], { defers: true }),
  board("owner id that starts with a dash", ["--mine", "-x"], { defers: true }),
  board("owner id missing", ["--mine"], { defers: true }),
  board("publish alone writes a file", ["--publish", "board.json"], { defers: true }),
  board("empty publish path", ["--nudge", "--publish", ""], { defers: true }),
  board("empty plans path", ["--plans-dir", ""], { defers: true }),
  board("tilde plans path", ["--plans-dir", "~/plans"], { defers: true }),
  board("double slash plans path", ["--plans-dir", "//tmp/none"], { defers: true }),
  board("existing plans folder", ["--plans-dir", "."], { defers: true }),
  board("plans folder is a file", ["--plans-dir", "file"], { files: { file: "x" }, defers: true }),
  board("plans folder below a file", ["--plans-dir", "file/x"], {
    files: { file: "x" },
    defers: true,
  }),
  board("dangling plans folder", ["--plans-dir", "gone"], {
    links: { gone: "no-such-target" },
    defers: true,
  }),
  board("long plans folder name", ["--plans-dir", "n".repeat(130)], { defers: true }),
  board("non-ASCII plans folder name", ["--plans-dir", "caf\u00e9"], { defers: true }),
  board("assets file present", [], { home: { "assets.yaml": "providers: []\n" }, defers: true }),
  board("plans folder present", [], { home: { "plans/x.md": "# x\n" }, defers: true }),
  board("ledger present", [], { home: { "ledger.jsonl": "" }, defers: true }),
  board("worktree summary present", [], { home: { ".worktrees-abc.json": "{}\n" }, defers: true }),
  board("dangling assets", [], { homeLinks: { "assets.yaml": "no-such-target" }, defers: true }),
  board("dangling ledger", [], { homeLinks: { "ledger.jsonl": "no-such-target" }, defers: true }),
  board("dangling plans", [], { homeLinks: { plans: "no-such-target" }, defers: true }),
  board("config directory is a file", [], {
    defaultAssets: true,
    home: { ".config": "not a directory\n" },
    defers: true,
  }),
  board("repo policy in the checkout", [], {
    files: { ".agents/orchestration.md": "# Orchestration policy\n" },
    defers: true,
  }),
  board("AGENTS.md in the checkout", [], { files: { "AGENTS.md": "# Agents\n" }, defers: true }),
  board("policy is a dangling link", [], {
    links: { "AGENTS.md": "no-such-target" },
    defers: true,
  }),
  board("policy below a file", [], { files: { ".agents": "x" }, defers: true }),

  tick("no arguments", []),
  tick("invalid owner id", ["--mine", "two words"]),
  tick("owner id with a flag in front", ["--mine", "a|b", "x.threads.json"]),
  tick("managed without a snapshot", ["--managed"]),
  tick("managed with a plain snapshot name", ["--managed", "x.json"]),
  tick("managed with two snapshots", ["--managed", "a.threads.json", "b.threads.json"]),
  tick("managed with a harness", ["--managed", "--from", "t3", "x.threads.json"]),
  tick("managed with a batch snapshot", ["--managed", "x.threads.json", "--snapshot", "y.json"]),
  tick("managed after the snapshot", ["x.json", "--managed"]),
  tick("harness without listings", ["--from", "t3"]),
  tick("codex without listings", ["--from=codex"]),
  tick("harness and batch snapshot", ["--from", "t3", "--snapshot", "x.json"]),
  tick("harness and batch snapshot with a listing", ["--from", "t3", "--snapshot", "x.json", "l"]),
  tick("batch snapshot with a positional", ["--snapshot", "x.json", "y.json"]),
  tick("two positionals", ["a.json", "b.json"]),
  tick("plans folder with a positional", ["--plans-dir", "p", "x.threads.json"]),
  tick("owner id with a positional", ["--mine", "owner", "x.threads.json"]),
  tick("plans folder alone", ["--plans-dir", "p"]),
  tick("missing listing", ["--from", "t3", "missing.json"]),
  tick("missing listing glued", ["--from=t3", "missing.json"]),
  tick("missing first listing", ["--from", "t3", "missing.json", "present.json"], {
    files: { "present.json": emptyPage },
  }),
  tick("missing batch snapshot", ["--snapshot", "missing.json"]),
  tick("missing batch snapshot with an owner", ["--snapshot", "missing.json", "--mine", "o"]),
  tick("missing batch snapshot with a plans folder", ["--snapshot", "m.json", "--plans-dir", "p"]),
  tick("missing snapshot", ["missing.threads.json"]),
  tick("missing snapshot with another name", ["missing.json"]),
  tick("missing managed snapshot", ["--managed", "missing.threads.json"]),
  tick("missing snapshot in a missing folder", ["no/such/dir/x.threads.json"]),
  tick("empty conversation snapshot", ["--snapshot", "empty.json"], {
    files: { "empty.json": emptyThreads },
  }),
  tick("empty conversation snapshot with an owner", ["--snapshot", "empty.json", "--mine", "o"], {
    files: { "empty.json": emptyThreads },
  }),

  tick("codex listing", ["--from", "codex", "missing.json"], { defers: true }),
  tick("existing T3 listing", ["--from", "t3", "present.json"], {
    files: { "present.json": emptyPage },
    defers: true,
  }),
  tick("snapshot with threads", ["--snapshot", "one.json"], {
    files: { "one.json": '{"threads": [{"id": "a"}]}\n' },
    defers: true,
  }),
  tick("snapshot with another key", ["--snapshot", "extra.json"], {
    files: { "extra.json": '{"threads": [], "listing": {}}\n' },
    defers: true,
  }),
  tick("snapshot that is not JSON", ["--snapshot", "bad.json"], {
    files: { "bad.json": "{" },
    defers: true,
  }),
  tick("snapshot with a byte order mark", ["--snapshot", "bom.json"], {
    files: { "bom.json": "\ufeff" + emptyThreads },
    defers: true,
  }),
  tick("snapshot above the size cap", ["--snapshot", "big.json"], {
    files: { "big.json": pad(emptyThreads, 70_000) },
    defers: true,
  }),
  tick("snapshot is a FIFO", ["--snapshot", "pipe.json"], { fifos: ["pipe.json"], defers: true }),
  tick("snapshot is /dev/zero", ["--snapshot", "zero.json"], {
    links: { "zero.json": "/dev/zero" },
    defers: true,
  }),
  tick("snapshot is a directory", ["--snapshot", "."], { defers: true }),
  tick("empty snapshot beside a plans folder", ["--snapshot", "empty.json", "--plans-dir", "p"], {
    files: { "empty.json": emptyThreads, "p/x.md": "# x\n" },
    defers: true,
  }),
  tick("snapshot is a dangling link", ["--snapshot", "gone.json"], {
    links: { "gone.json": "no-such-target" },
    defers: true,
  }),
  tick("existing single snapshot", ["x.threads.json"], {
    files: { "x.threads.json": emptyThreads },
    defers: true,
  }),
  tick("plan without a snapshot", ["x.threads.json"], {
    files: { "x.md": "# x\n" },
    defers: true,
  }),
  tick("single snapshot below a file", ["file/x.threads.json"], {
    files: { file: "x" },
    defers: true,
  }),
  tick("single snapshot is a dangling link", ["gone.threads.json"], {
    links: { "gone.threads.json": "no-such-target" },
    defers: true,
  }),
  tick("tilde snapshot", ["~/x.threads.json"], { defers: true }),
  tick("double slash snapshot", ["//tmp/none.threads.json"], { defers: true }),
  tick("repo policy", ["--repo", ".", "x.threads.json"], { defers: true }),
  tick("assets flag", ["--assets", "a.yaml", "x.threads.json"], { defers: true }),
  tick("full", ["--full", "x.threads.json"], { defers: true }),
  tick("unknown harness", ["--from", "slack", "x.json"], { defers: true }),
  tick("abbreviated flag", ["--snap", "x.json"], { defers: true }),
  tick("help", ["--help"], { defers: true }),
  tick("positionals split by a flag", ["a.json", "--mine", "o", "b.json"], { defers: true }),
  tick("repeated flag", ["--snapshot", "a.json", "--snapshot", "b.json"], { defers: true }),
  tick("empty batch snapshot", ["--snapshot", ""], { defers: true }),
  tick("empty plans folder beside a refusal", ["--plans-dir", "", "x.json", "y.json"], {
    defers: true,
  }),
  tick("assets file present", ["x.threads.json"], {
    home: { "assets.yaml": "providers: []\n" },
    defers: true,
  }),
  tick("repo policy in the checkout", ["x.threads.json"], {
    files: { ".agents/orchestration.md": "# Orchestration policy\n" },
    defers: true,
  }),

  snap("no arguments", []),
  snap("harness without listings", ["--from", "t3"]),
  snap("out without listings", ["--out", "snapshot.json"]),
  snap("codex without listings", ["--from=codex"]),
  snap("listing without a harness", ["listing.json"]),
  snap("listing without a harness beside out", ["listing.json", "--out", "snapshot.json"]),
  snap("missing listing", ["--from", "t3", "missing.json"]),
  snap("missing listing glued", ["--from=t3", "missing.json"]),
  snap("missing listing beside out", ["--from", "t3", "missing.json", "--out", "snapshot.json"]),
  snap("missing listing before the harness", ["missing.json", "--from", "t3"]),
  snap("missing first listing", ["--from", "t3", "missing.json", "present.json"], {
    files: { "present.json": emptyPage },
  }),
  snap("one empty T3 page", ["--from", "t3", "page.json"], { files: { "page.json": emptyPage } }),
  snap("one empty T3 page with spacing", ["--from=t3", "page.json"], {
    files: { "page.json": '{ "total" : 0,\n "threads" : [] , "nextCursor" : null }\n' },
  }),

  snap("codex rollout", ["--from", "codex", "missing.json"], { defers: true }),
  snap("unknown harness", ["--from", "slack", "x.json"], { defers: true }),
  snap("empty page written to a file", ["--from", "t3", "page.json", "--out", "snapshot.json"], {
    files: { "page.json": emptyPage },
    defers: true,
  }),
  snap("two pages", ["--from", "t3", "page.json", "page.json"], {
    files: { "page.json": emptyPage },
    defers: true,
  }),
  snap("page with threads", ["--from", "t3", "page.json"], {
    files: { "page.json": '{"threads":[{"id":"a"}],"nextCursor":null,"total":1}' },
    defers: true,
  }),
  snap("page with a cursor", ["--from", "t3", "page.json"], {
    files: { "page.json": '{"threads":[],"nextCursor":null,"total":0,"cursor":0}' },
    defers: true,
  }),
  snap("page with a next page", ["--from", "t3", "page.json"], {
    files: { "page.json": '{"threads":[],"nextCursor":5,"total":0}' },
    defers: true,
  }),
  snap("structured content", ["--from", "t3", "page.json"], {
    files: { "page.json": '{"structuredContent":{"threads":[]}}' },
    defers: true,
  }),
  snap("listing that is not JSON", ["--from", "t3", "page.json"], {
    files: { "page.json": "nope" },
    defers: true,
  }),
  snap("listing is a directory", ["--from", "t3", "."], { defers: true }),
  snap("empty listing name", ["--from", "t3", ""], { defers: true }),
  snap("listing is a FIFO", ["--from", "t3", "pipe.json"], { fifos: ["pipe.json"], defers: true }),
  snap("listing is /dev/zero", ["--from", "t3", "zero.json"], {
    links: { "zero.json": "/dev/zero" },
    defers: true,
  }),
  snap("listing is a dangling link", ["--from", "t3", "gone.json"], {
    links: { "gone.json": "no-such-target" },
    defers: true,
  }),
  snap("listing below a file", ["--from", "t3", "file/x.json"], {
    files: { file: "x" },
    defers: true,
  }),
  snap("tilde listing", ["--from", "t3", "~/x.json"], { defers: true }),
  snap("repo policy flag", ["--from", "t3", "--repo", ".", "x.json"], { defers: true }),
  snap("empty out path", ["--from", "t3", "x.json", "--out", ""], { defers: true }),
  snap("help", ["--help"], { defers: true }),
  snap("abbreviated flag", ["--fro", "t3", "x.json"], { defers: true }),
  snap("assets file present", ["--from", "t3", "missing.json"], {
    home: { "assets.yaml": "providers: []\n" },
    defers: true,
  }),
  snap("repo policy in the checkout", ["--from", "t3", "missing.json"], {
    files: { "AGENTS.md": "# Agents\n" },
    defers: true,
  }),
];

/** Every entry below `dir`: kind, bytes or link target, so a stray write cannot go unnoticed. */
function tree(dir: string, base = dir): Record<string, string> {
  const found: Record<string, string> = {};
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    const info = lstatSync(path);
    const key = path.slice(base.length);
    if (info.isDirectory()) {
      found[key] = "dir";
      Object.assign(found, tree(path, base));
    } else if (info.isSymbolicLink()) found[key] = "link:" + readlinkSync(path);
    else if (info.isFile()) found[key] = "file:" + readFileSync(path).toString("latin1");
    else found[key] = "special";
  }
  return found;
}

function lay(dir: string, files: Record<string, string>): void {
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, name)), { recursive: true });
    writeFileSync(join(dir, name), text);
  }
}

function link(dir: string, links: Record<string, string>): void {
  for (const [name, target] of Object.entries(links)) {
    mkdirSync(dirname(join(dir, name)), { recursive: true });
    symlinkSync(target, join(dir, name));
  }
}

function port(spec: Case, env: BoardEnv): BoardCommandResult {
  const run = { board: runBoard, tick: runTick, snapshot: runSnapshot }[spec.command];
  return run(spec.args, env);
}

for (const spec of cases) {
  await test(spec.name, () => {
    const sandbox = mkdtempSync(join(tmpdir(), "board-parity-"));
    try {
      const home = join(sandbox, "home");
      const work = join(sandbox, "work");
      mkdirSync(home);
      mkdirSync(work);
      lay(home, spec.home ?? {});
      lay(work, spec.files ?? {});
      link(home, spec.homeLinks ?? {});
      link(work, spec.links ?? {});
      for (const fifo of spec.fifos ?? [])
        assert.equal(spawnSync("mkfifo", [join(work, fifo)]).status, 0);
      const assets =
        spec.defaultAssets === true
          ? join(home, ".config/agent-orchestration/assets.yaml")
          : join(sandbox, spec.assetsAt ?? "home/assets.yaml");
      const env: BoardEnv = { cwd: work, assetsPath: assets, home };
      const before = tree(sandbox);
      const actual = port(spec, env);
      assert.deepEqual(tree(sandbox), before, "the port must not write");
      if (spec.defers === true) {
        assert.equal(actual.status, "defer", spec.name);
        return;
      }
      assert.equal(actual.status, "handled", JSON.stringify(actual));
      const expected = spawnSync(orch.file, [...orch.lead, spec.command, ...spec.args], {
        cwd: work,
        encoding: "utf8",
        timeout: 30_000,
        env: {
          PATH: process.env.PATH,
          HOME: home,
          ...(spec.defaultAssets === true ? {} : { AGENT_ORCHESTRATION_ASSETS: assets }),
          LANG: "C.UTF-8",
          PYTHONDONTWRITEBYTECODE: "1",
        },
      });
      assert.deepEqual(tree(sandbox), before, "the oracle must not write for a handled case");
      assert.equal(actual.stdout, expected.stdout);
      assert.equal(actual.stderr, expected.stderr);
      assert.equal(actual.exitCode, expected.status);
    } finally {
      rmSync(sandbox, { recursive: true, force: true });
    }
  });
}
