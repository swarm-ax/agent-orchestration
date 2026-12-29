// B5f: `advicePlan` then `landingAdvice` against Python's `orch_worktrees.landing_advice` on real
// checkouts (linked, locked, prunable and detached worktrees; branch names with quotes, Unicode,
// U+2028, U+FFFD and a byte that is not UTF-8), with generated assets and policies. A Defer must
// come from the plan, before any effect; Python's own `worktree remove` and GitHub reads are
// stubbed, so its auto retirement changes nothing here.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { after, test } from "node:test";

import { loadAssets, spawnExec } from "../../../core/entry.ts";
import type { ExecOutcome, ExecRequest } from "../../../core/entry.ts";
import { Defer } from "../../review/report-text.ts";
import { checkoutRoot, readPolicy } from "../../selection/io.ts";
import { advicePlan, INSPECT, landingAdvice } from "./entry.ts";
import type { AdvicePorts, LocalGitPorts } from "./entry.ts";
import { generator } from "./gh-harness.process.test.ts";

const SCRIPTS = join(import.meta.dirname, "../../../../../skills/agent-orchestration/scripts");
// Absolute, under the runner's TMPDIR, as git runs here.
const top = mkdtempSync(join(resolve(process.env["TMPDIR"] ?? "/tmp"), "b5f-advice-"));
after(() => rmSync(top, { recursive: true, force: true }));
const ENV = { PATH: process.env["PATH"] ?? "/usr/bin:/bin", HOME: top, GIT_CONFIG_NOSYSTEM: "1" };
const SETUP = { ...ENV, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com" };

function git(cwd: string, args: readonly string[]): string {
  const env = { ...SETUP, GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com" };
  const run = spawnSync("git", args, { cwd, env, encoding: "utf8" });
  assert.equal(run.status, 0, String(run.error ?? run.stderr));
  return run.stdout.trim();
}

type Checkout = { readonly dirs: readonly string[]; readonly heads: readonly string[] };

/** A checkout with one commit per head, each named as `landing_advice` reads it differently. */
function checkout(name: string, policy: Record<string, string>): Checkout {
  const dir = join(top, name);
  mkdirSync(join(dir, "sub"), { recursive: true });
  git(dir, ["init", "-q", "-b", "main"]);
  for (const [file, text] of Object.entries(policy)) {
    mkdirSync(dirname(join(dir, file)), { recursive: true });
    writeFileSync(join(dir, file), text);
  }
  const heads = Array.from({ length: 13 }, (_, at) => {
    git(dir, ["commit", "-q", "--allow-empty", "-m", `c${at}`]);
    return git(dir, ["rev-parse", "HEAD"]);
  });
  const tree = (at: number) => join(top, `${name}-wt-${at}`);
  const linked = (at: number, branch: string) => {
    git(dir, ["branch", branch, heads[at] ?? ""]);
    git(dir, ["worktree", "add", "-q", tree(at), branch]);
  };
  linked(0, "locked");
  git(dir, ["worktree", "lock", "--reason", "kept", tree(0)]);
  linked(1, "feat");
  linked(2, "two-a");
  git(dir, ["branch", "two-b", heads[2] ?? ""]);
  git(dir, ["branch", "solo", heads[3] ?? ""]);
  linked(4, "\u00f1ame");
  // A branch git lists with a byte that is not UTF-8.
  const raw = Buffer.concat([Buffer.from(join(dir, ".git/refs/heads/b")), Buffer.from([0xff])]);
  writeFileSync(raw, `${heads[5] ?? ""}\n`);
  linked(6, "x\u2028y");
  linked(7, "a'b$c");
  linked(9, "gone");
  rmSync(tree(9), { recursive: true, force: true });
  linked(10, "fffd-\ufffd");
  git(dir, ["branch", "det", heads[11] ?? ""]);
  git(dir, ["worktree", "add", "-q", "--detach", tree(11), heads[11] ?? ""]);
  return { dirs: [dir, dir, dir, join(dir, "sub"), tree(1)], heads };
}

const AGENTS = "# Agents\n\n## Orchestration\n- Review: cross-family\n- Land: queue\n";
const plain = checkout("plain", {});
const policed = checkout("policed", { "AGENTS.md": AGENTS });
const override = { dirs: [join(top, "override")], heads: ["1a".repeat(20)] };
mkdirSync(override.dirs[0] ?? "");
writeFileSync(join(top, "override/AGENTS.md"), "## Orchestration\n- Worktrees: retire=off\n");
const elsewhere = { dirs: [join(top, "elsewhere"), join(top, "missing")], heads: plain.heads };
mkdirSync(join(top, "elsewhere"));
const CHECKOUTS = [plain, plain, plain, policed, policed, elsewhere];

const space = (body: string) => `preferences:\n  worktrees:${body}\n`;
const ASSETS: readonly (string | Uint8Array)[] = [
  "",
  "",
  "version: 1\nproviders:\n  - id: a\n  - id: b\n",
  "preferences: {}\n",
  "preferences: 3\n",
  space(""),
  space(" {}"),
  ...["advise", "advise", "off", "off", "auto"].flatMap((value) => [
    space(`\n    retire: ${value}`),
    space(` {retire: "${value}"}`),
    space(`\n    retire: '${value}'  # why`),
  ]),
  space("\n    retire: never"),
  space("\n    retire:"),
  space("\n    retire: Off"),
  space("\n    retire: off\u00a0"),
  space("\n    retire: off\t"),
  space(" [retire]"),
  space(" off"),
  space("\n    retire: off\n    idle: 3"),
  space("\n    retire: never\n    min_idle_hours: 2"),
  "preferences:\n  review: {strict: true}\n  worktrees:\n    retire: advise\n",
  // The plan defers on these.
  space("\n    min_idle_hours: 2"),
  "harnesses: {}\n",
  Uint8Array.from([0x70, 0xff, 0x0a]),
];
const assetFiles = ASSETS.map((text, at) => {
  const path = join(top, `assets-${at}.yaml`);
  writeFileSync(path, text);
  return path;
});
const unreadable = join(top, "unreadable.yaml");
writeFileSync(unreadable, "");
chmodSync(unreadable, 0);
const COMMON = [...assetFiles.slice(0, -3), join(top, "no-assets.yaml")];
const RARE = [...assetFiles.slice(-3), unreadable];

const ORACLE = String.raw`
import argparse, base64, json, sys
sys.path.insert(0, sys.argv[1])
import orch
core = orch._review_outcome.args[0]
wt = orch._sibling_module("orch_worktrees")
read = wt._worktree_git
guarded = lambda repo, *args: "" if args[:2] == ("worktree", "remove") else read(repo, *args)
wt._github = lambda repo, branch: None

def given(refs, listed):
    # subprocess.run(encoding="utf-8", errors="surrogateescape") text, as _worktree_git strips it.
    def run(repo, *args):
        data = base64.b64decode(refs if args[0] == "for-each-ref" else listed)
        return data.decode("utf-8", "surrogateescape").replace("\r\n", "\n").replace("\r", "\n").strip()
    return run

out = []
for op in json.load(sys.stdin):
    wt._worktree_git = given(op["refs"], op["listed"]) if "refs" in op else guarded
    a = argparse.Namespace(repo=op["repo"], assets=op["assets"], adapter=op["adapter"])
    try:
        advice = wt.landing_advice(core, a, op["head"])
        # The engine names 'orch worktrees'; unchanged Python still names 'orch.py'.
        out.append(["ok", advice.replace("orch.py worktrees", "orch worktrees")])
    except Exception as exc:
        out.append(["raise", type(exc).__name__])
print(json.dumps(out))
`;

type Op = {
  repo: string;
  assets: string;
  adapter: string | null;
  head: string;
  refs?: string;
  listed?: string;
};

function python(ops: readonly Op[]): unknown[] {
  const env = { ...ENV, PYTHONIOENCODING: "utf-8", AO_NO_DAEMON: "1" };
  const run = spawnSync("python3", ["-c", ORACLE, SCRIPTS], {
    env,
    input: JSON.stringify(ops),
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  assert.equal(run.status, 0, String(run.error ?? run.stderr));
  return JSON.parse(run.stdout) as unknown[];
}

const PORTS: AdvicePorts = {
  // `_read_assets`: a missing file is empty; any other OSError and a UnicodeError raise.
  assets: (a) => {
    const load = loadAssets(String(a["assets"]), (path) => {
      try {
        return readFileSync(path);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
        throw error;
      }
    });
    if (!load.ok) throw new Error(load.message);
    return load.assets;
  },
  policy: (dir) => readPolicy(dir, () => [], false),
  repoDir: (directory) => checkoutRoot(directory, ENV),
  assetsFile: (a) => String(a["assets"]),
};
const GIT: LocalGitPorts = {
  exec: spawnExec,
  env: ENV,
  clock: () => 0,
  gitDeadline: null,
  platform: "linux",
};

function operations(count: number): Op[] {
  const gen = generator(617_51);
  return Array.from({ length: count }, () => {
    const where = gen.next() < 0.005 ? override : gen.pick(CHECKOUTS);
    const repo = gen.pick(where.dirs);
    const head = gen.next() < 0.03 ? gen.pick(["", "0".repeat(40), "main"]) : gen.pick(where.heads);
    const adapter = gen.pick(["github", "/opt/adapter", "/opt/adapter", "/opt/adapter", null]);
    const assets = gen.pick(gen.next() < 0.01 ? RARE : COMMON);
    return { repo, assets, adapter, head };
  });
}

void test("3,300 seeded worktree advices match Python's landing_advice (B5f)", (t) => {
  const ops = operations(3300);
  const expected = python(ops);
  const seen = new Map<string, number>();
  const why = new Map<string, number>();
  let deferred = 0;
  let retiring = 0;
  for (const [index, op] of ops.entries()) {
    const a = { repo: op.repo, assets: op.assets, adapter: op.adapter };
    let plan;
    try {
      plan = advicePlan(PORTS, a);
    } catch (error) {
      if (!(error instanceof Defer)) throw error;
      deferred += 1;
      why.set(error.message, (why.get(error.message) ?? 0) + 1);
      continue;
    }
    // Python retires these with its own inspection; the engine asks `swarmready`.
    if ("assetsFile" in plan) {
      retiring += 1;
      continue;
    }
    const got = landingAdvice(GIT, plan, a, op.head);
    assert.deepEqual(["ok", got], expected[index], `op ${index}: ${JSON.stringify(op)}`);
    const kind = got === "" || got === INSPECT ? JSON.stringify(got) : got.split(" --branch ")[0];
    seen.set(kind ?? "", (seen.get(kind ?? "") ?? 0) + 1);
  }
  const stats = JSON.stringify([...seen]);
  assert.equal(seen.size, 3, stats);
  for (const count of seen.values()) assert.ok(count > 300, stats);
  const compared = ops.length - deferred - retiring;
  assert.ok(compared >= 3000, `compared ${compared}`);
  assert.ok(deferred < ops.length * 0.05, `deferred ${deferred}: ${JSON.stringify([...why])}`);
  t.diagnostic(`deferred ${deferred} ${JSON.stringify([...why])}; ${stats}`);
});

// Bytes git may print: line breaks Python splits on, spaces it strips, and sequences UTF-8 rejects.
const PIECES = [
  ..."ab-/'$ \t\r\n\0".split("").map((char) => [char.charCodeAt(0)]),
  [0x0d, 0x0a],
  [0x85],
  [0xc2, 0x85],
  [0xe2, 0x80, 0xa8],
  [0xef, 0xbf, 0xbd],
  [0xef, 0xbb, 0xbf],
  [0xc3, 0xb1],
  [0xe3, 0x80, 0x80],
  [0xf0, 0x9f, 0x98, 0x80],
  [0xff],
  [0xc3],
  [0xc0, 0xaf],
  [0xe0, 0x80, 0x80],
  [0xe0, 0xa0],
  [0xed, 0xa0, 0x80],
  [0xf4, 0x90, 0x80, 0x80],
  [0xf8, 0x88, 0x80, 0x80, 0x80],
];

// Text a branch name can be: the advice then names it, quoted as `shlex.quote` quotes it.
const CLEAN = PIECES.filter((piece) => {
  const text = Buffer.from(piece).toString("utf8");
  const named = text.length === 1 && "abcdefghijklmnopqrstuvwxyz'$/-".includes(text);
  return named || [0xef, 0xc3, 0xf0].includes(piece[0] ?? 0);
});

void test("2,000 seeded git outputs decode, strip and split as Python's surrogateescape text (B5f)", () => {
  const gen = generator(617_52);
  const repo = join(top, "elsewhere");
  const b64 = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64");
  const main = Buffer.from("worktree /r\0HEAD 1a\0branch refs/heads/main\0\0worktree /w\0");
  const outputs = Array.from({ length: 2000 }, () => {
    const pieces = gen.next() < 0.4 ? CLEAN : PIECES;
    const name = Array.from({ length: 1 + Math.floor(gen.next() * 5) }, () => gen.pick(pieces));
    const refs = Buffer.from([...name.flat(), ...(gen.next() < 0.5 ? [0x0a] : [])]);
    const line = Buffer.from([...Buffer.from("branch refs/heads/"), ...name.flat()]);
    const tail = gen.next() < 0.3 ? Buffer.from("x\0\0") : Buffer.from("\0\0");
    return { refs, listed: Buffer.concat([main, line, tail]), adapter: gen.pick(["github", null]) };
  });
  const ops = outputs.map((out) => ({
    repo,
    assets: join(top, "no-assets.yaml"),
    adapter: out.adapter,
    head: "h",
    refs: b64(out.refs),
    listed: b64(out.listed),
  }));
  const expected = python(ops);
  let advised = 0;
  for (const [index, op] of ops.entries()) {
    const { refs, listed } = outputs[index] ?? assert.fail();
    const exec = (request: ExecRequest): ExecOutcome => {
      const stdout = request.args[0] === "for-each-ref" ? refs : listed;
      return { kind: "exit", status: 0, stdout, stderr: new Uint8Array() };
    };
    const a = { repo, assets: op.assets, adapter: op.adapter };
    const got = landingAdvice({ ...GIT, exec }, advicePlan(PORTS, a), a, op.head);
    assert.deepEqual(["ok", got], expected[index], `op ${index}: ${JSON.stringify([...refs])}`);
    if (got !== "" && got !== INSPECT) advised += 1;
  }
  assert.ok(advised > 300, `${advised} advised`);
});
