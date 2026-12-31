import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { mock } from "node:test";

import { guardDefer } from "../../../tooling/parity/write-guard.ts";
import { recordCall } from "../../slice-router/record.ts";
import { runPolicy, type SelectionResult } from "./entry.ts";

// What `policy` must not answer from a file, a path or a character it does not read as Python does:
// each case is either byte for byte what the real orch.py prints, or a defer with a pinned reason.
const root = new URL("../../../../", import.meta.url).pathname;
const orch = join(root, "skills/agent-orchestration/scripts/orch.py");

type Text = string | Uint8Array;
type Case = {
  name: string;
  /** Files below the working directory. */
  files?: Record<string, Text>;
  assets?: string;
  /** `catalog.local.yaml`, beside assets.yaml. */
  catalog?: Text;
  harness?: string;
  /** Harness thread variables. */
  threads?: Record<string, string>;
  args?: string[];
  /** Changes the sandbox after its files are written. */
  arrange?: (work: string, sandbox: string) => void;
  defers?: string | undefined;
  /** What Python must print and its exit code (unless its Unicode version decides it), so a case
   * cannot pass on an unrelated answer. */
  says: string;
  exits: number | undefined;
};
const CATALOG = "local catalog needs Python";
const REPO = "--repo spelling needs Python";
const TEXT = "text needs Python";
const LINK = "link target needs Python";
const STRUCTURE = "assets structure needs Python";
const MAPPING = "assets are not a mapping";
const MARKUP = "assets markup needs Python";
const REASONS = [CATALOG, REPO, TEXT, LINK, STRUCTURE, MAPPING, MARKUP];

const policy = (...lines: string[]): Record<string, Text> => ({
  ".agents/orchestration.md": lines.join("\n") + "\n",
});
const LINKED = { ...policy("- Review: [doc](guide.md)"), "guide.md": "x\n" };
const invalid = Uint8Array.from([35, 32, 255, 10]);
const catalog = (name: string, text: Text, rest: Partial<Case> = {}): Case => ({
  name: "catalog: " + name,
  files: LINKED,
  catalog: text,
  says: "",
  exits: 1,
  defers: CATALOG,
  ...rest,
});
const VALID = "ok: policy valid (1 field)";
const denied = (_work: string, sandbox: string) => {
  fs.chmodSync(join(sandbox, "catalog.local.yaml"), 0);
};

const cases: Case[] = [
  ...[[], ["--full"], ["--check"], ["--review-required", "yes"]].flatMap((mode) =>
    [["--repo-dir", "."], ["--repo-dir=."]].map((repo) => ({
      name: `checkout alias ${repo.join(" ")} ${mode.join(" ")}`,
      files: LINKED,
      args: [...repo, ...mode],
      says: mode.includes("--check") ? VALID : "",
      exits: 0,
    })),
  ),
  {
    name: "checkout alias with a missing directory reports the correction without writes",
    args: ["--repo-dir", "missing"],
    says: "corrected example:",
    exits: 2,
  },
  {
    name: "checkout aliases repeated answer without writes",
    args: ["--repo", ".", "--repo-dir", "."],
    says: "",
    exits: 0,
  },
  catalog("readable", "models:\n  - id: local-1\n    family: other\n", {
    says: VALID,
    exits: 0,
    defers: undefined,
  }),
  catalog("empty", "", { says: VALID, exits: 0, defers: undefined }),
  // Root reads a file of any mode, so only another user can see the refusal.
  ...(process.getuid?.() === 0 ? [] : [catalog("unreadable", "", { arrange: denied })]),
  catalog("not UTF-8", invalid),
  catalog("not UTF-8, plain policy with a bad publish mode", invalid, {
    files: policy("- Publish-mode: bad"),
    args: ["--repo", "."],
  }),
  catalog("not UTF-8 without a policy", invalid, { files: {} }),
  catalog("not UTF-8 with --review-required", invalid, {
    args: ["--repo", ".", "--review-required", "yes"],
  }),
  catalog("a model without an ID", "models:\n  - family: other\n", {
    says: "KeyError: 'id'",
    defers: "reviewer selection: a model has no id",
  }),
  catalog("an integer Python refuses", `quirks: {x: ${"9".repeat(5000)}}\n`),
  catalog("a directory", "", {
    arrange: (_work, sandbox) => {
      fs.rmSync(join(sandbox, "catalog.local.yaml"));
      fs.mkdirSync(join(sandbox, "catalog.local.yaml"));
    },
  }),
  catalog("a dangling link", "", {
    arrange: (_work, sandbox) => {
      fs.rmSync(join(sandbox, "catalog.local.yaml"));
      fs.symlinkSync("nowhere", join(sandbox, "catalog.local.yaml"));
    },
    says: VALID,
    exits: 0,
    defers: undefined,
  }),
  catalog("a retro repair comes first", invalid, {
    assets: "preferences: {retro: 1}\n",
    says: "write preferences.retro as a map",
    defers: undefined,
  }),

  {
    name: "link: a target name that is not UTF-8",
    files: { ...policy("- Review: [doc](byte-in)"), "docs/x": "" },
    arrange: (work) => {
      const odd = Buffer.concat([Buffer.from("docs/byte-"), Buffer.from([255])]);
      fs.writeFileSync(Buffer.concat([Buffer.from(work + "/"), odd]), "x\n");
      fs.symlinkSync(odd, join(work, "byte-in"));
    },
    says: VALID,
    exits: 0,
    defers: LINK,
  },
  {
    name: "link: chains, parents and repeated links",
    files: {
      ...policy(
        "- Review: [a](one) [b](up/x.md) [c](deep/two/x.md) [d](self/a/x.md) [e](x/../one)",
      ),
      "a/x.md": "",
      "deep/x": "",
    },
    arrange: (work) => {
      fs.symlinkSync("two", join(work, "one"));
      fs.symlinkSync("./a//x.md", join(work, "two"));
      fs.symlinkSync("deep/../a", join(work, "up"));
      fs.symlinkSync("../up", join(work, "deep/two"));
      fs.symlinkSync(work, join(work, "self"));
    },
    says: VALID,
    exits: 0,
  },
  {
    name: "link: a link read twice still leaves the checkout",
    files: policy("- Review: [a](twice)"),
    arrange: (work, sandbox) => {
      fs.mkdirSync(join(sandbox, "away"));
      fs.writeFileSync(join(sandbox, "away/x"), "");
      fs.symlinkSync("../away", join(work, "gate"));
      fs.symlinkSync("gate/../work/gate/x", join(work, "twice"));
    },
    says: "broken link 'twice'",
    exits: 1,
  },
  {
    name: "link: out of the checkout and back",
    files: policy("- Review: [a](back/x.md) [b](away) [c](ring/x) [d](blocked/x)"),
    arrange: (work, sandbox) => {
      fs.writeFileSync(join(work, "x.md"), "");
      fs.symlinkSync("../work", join(work, "back"));
      fs.symlinkSync("../away", join(work, "away"));
      fs.symlinkSync("ring", join(work, "ring"));
      fs.symlinkSync("x.md", join(work, "blocked"));
      fs.writeFileSync(join(sandbox, "away"), "");
    },
    says: "error: Review: broken link 'away' (not found in repo)\nerror: Review: broken link 'ring/x'",
    exits: 1,
  },

  {
    name: "harness: an empty name and none detected",
    files: policy("- Implement: a"),
    assets: 'harnesses: {"": {preferences: {retro: false}}}\n',
    says: VALID,
    exits: 0,
  },
  {
    name: "harness: a provider without an ID",
    files: policy("- Implement: a"),
    assets:
      "providers: [{id: ''}]\nharnesses: {codex: {providers: {'': {service_tier: default}}}}\n",
    harness: "codex",
    says: "'' is not a canonical provider ID",
    exits: 1,
    defers: STRUCTURE,
  },

  {
    name: "assets: a list",
    files: policy("- Implement: a"),
    assets: "[]\n",
    says: "expected a top-level mapping",
    exits: 1,
    defers: MAPPING,
  },

  // Python drops one byte order mark, then takes any Unicode whitespace as the indent.
  ...(
    [
      ["a byte order mark and a tab", "\ufeff\t"],
      ["a no-break space and a tab", "\u00a0\t"],
      ["an ideographic space, a space and a tab", "\u3000 \t"],
      ["a byte order mark, a no-break space and a tab", "\ufeff\u00a0\t"],
      ["a separator and a tab", "\x1f\t"],
    ] as const
  ).flatMap(([name, indent]) =>
    ["\n", "\r\n"].map((end) => ({
      name: `indent: ${name}, ${end === "\n" ? "LF" : "CRLF"}`,
      files: policy("- Implement: a"),
      assets: [indent + "preferences:", "  retro:", "    default_lane: direct", ""].join(end),
      says: "invalid indentation",
      exits: 1,
      defers: indent === "\ufeff\t" ? undefined : TEXT,
    })),
  ),
  {
    name: "indent: a byte order mark alone",
    files: policy("- Implement: a"),
    assets: "\ufeffpreferences:\n  retro:\n    default_lane: direct\n",
    says: VALID,
    exits: 0,
  },

  ...(
    [
      ["around the override", { AGENT_ORCHESTRATION_HARNESS: "\u00a0codex\u00a0" }, 1, TEXT],
      ["as the T3 thread", { T3CODE_THREAD_ID: "\u3000", CODEX_THREAD_ID: "x" }, 1, TEXT],
      ["as the Codex thread", { CODEX_THREAD_ID: "\u2003" }, 0, TEXT],
      ["of plain spaces", { AGENT_ORCHESTRATION_HARNESS: "  codex " }, 1, undefined],
    ] as const
  ).map(([name, threads, exits, defers]) => ({
    name: "harness: whitespace " + name,
    files: policy("- Implement: a"),
    assets: "harnesses: {codex: {preferences: {retro: {default_lane: bad}}}}\n",
    threads: { ...threads },
    says: exits === 1 ? "harnesses.codex.preferences.retro.default_lane" : VALID,
    exits,
    defers,
  })),

  ...(
    [
      ["new in Unicode 17", "\u{1faea}", undefined, TEXT],
      ["new in Unicode 17, right to left", "a\u088f", undefined, TEXT],
      ["never printable", "a\u200bb", 1, TEXT],
      ["ASCII", "reasoning effort", 0, undefined],
    ] as const
  ).map(([name, key, exits, defers]) => ({
    name: "effort key: " + name,
    files: policy("- Implement: a"),
    assets: `providers: [{id: p}]\nharnesses: {codex: {providers: {p: {effort_key: ${key}}}}}\n`,
    harness: "codex",
    says: exits === 1 ? "expected a non-empty option key" : "",
    exits,
    defers,
  })),

  {
    name: "repo: ~ beside a directory of that name",
    files: { "~/.agents/orchestration.md": "- Land: b\n" },
    args: ["--repo", "~"],
    says: "no policy found",
    exits: 0,
  },
  {
    name: "repo: ~/ with =",
    files: { "~/work/x": "" },
    args: ["--repo=~/work"],
    says: "no policy found",
    exits: 0,
  },
  {
    name: "repo: two leading slashes",
    files: policy("- Publish-mode: bad"),
    args: ["--repo", "/SANDBOX/work"],
    says: "--repo //",
    exits: 1,
  },
  {
    name: "repo: .. after a missing directory",
    files: LINKED,
    args: ["--repo", "gone/.."],
    says: "Review: [doc](guide.md)",
    exits: 0,
    defers: REPO,
  },
  {
    name: "repo: .. after a directory",
    files: { ...policy("- Publish-mode: bad"), "sub/x": "" },
    args: ["--repo", "sub/.."],
    says: "then run orch.py policy --check --repo /",
    exits: 1,
  },

  ...(
    [
      // The oracle's own Unicode version decides how it prints these, so nothing is pinned.
      ["new in Unicode 17", "- Publish-mode: \u{1faea}", "Publish-mode", TEXT],
      ["unassigned until Unicode 18", "- Publish-mode: \u0558", "Publish-mode", TEXT],
      ["in an unknown key", "- \u{1faea}: a", "unknown policy key", TEXT],
      ["in a broken link", "- Land: [a](\u{1faea}.md)", "broken link", TEXT],
      [
        "Latin-1 letters and arrows",
        "- Publish-mode: a\u00f1o \u2192",
        "a\u00f1o \u2192",
        undefined,
      ],
      ["ideographs", "- Publish-mode: \u914d\u7f6e", "\u914d\u7f6e", undefined],
      ["never printable", "- Publish-mode: a\u200bb", "a\\u200bb", TEXT],
    ] as const
  ).map(([name, line, says, defers]) => ({
    name: "text: " + name,
    files: policy(line),
    args: ["--repo", ".", ...(line.includes("](") ? ["--check"] : [])],
    says,
    exits: 1,
    defers,
  })),
];

type Box = { sandbox: string; work: string; env: Record<string, string | undefined> };
function boxed(spec: Partial<Case>, use: (box: Box) => void): void {
  const sandbox = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), "policy-defer-")));
  const work = join(sandbox, "work");
  try {
    const files = Object.entries(spec.files ?? {}).map(([name, text]) => [join(work, name), text]);
    if (spec.assets !== undefined) files.push([join(sandbox, "assets.yaml"), spec.assets]);
    if (spec.catalog !== undefined) files.push([join(sandbox, "catalog.local.yaml"), spec.catalog]);
    fs.mkdirSync(work);
    for (const [path, text] of files as [string, Text][]) {
      fs.mkdirSync(dirname(path), { recursive: true });
      fs.writeFileSync(path, text);
    }
    spec.arrange?.(work, sandbox);
    const env = {
      PATH: process.env.PATH,
      HOME: sandbox,
      AGENT_ORCHESTRATION_ASSETS: join(sandbox, "assets.yaml"),
      AGENT_ORCHESTRATION_HARNESS: spec.harness ?? "",
      ...spec.threads,
      LANG: "C.UTF-8",
      PYTHONDONTWRITEBYTECODE: "1",
    };
    use({ sandbox, work, env });
  } finally {
    fs.rmSync(sandbox, { recursive: true, force: true });
  }
}

const engine = (argv: string[], { sandbox, work, env }: Box): SelectionResult =>
  runPolicy(argv, { cwd: work, assetsPath: join(sandbox, "assets.yaml"), env });
function python(argv: string[], { work, env }: Box): SelectionResult {
  const options = { cwd: work, encoding: "utf8", env: { ...env, AO_ENGINE: "python" } } as const;
  const run = spawnSync("python3", ["-I", orch, "policy", ...argv], options);
  return { kind: "handled", exitCode: run.status ?? -1, stdout: run.stdout, stderr: run.stderr };
}

for (const spec of cases)
  void test("policy " + spec.name, () => {
    boxed(spec, (box) => {
      const argv = (spec.args ?? ["--repo", ".", "--check"]).map((arg) =>
        arg.replace("/SANDBOX", "/" + box.sandbox),
      );
      const actual = guardDefer(["policy", ...argv], () => engine(argv, box));
      const expected = python(argv, box);
      assert.ok(expected.kind === "handled");
      if (spec.exits !== undefined)
        assert.equal(expected.exitCode, spec.exits, expected.stdout + expected.stderr);
      assert.ok(
        (expected.stdout + expected.stderr).includes(spec.says),
        expected.stdout + expected.stderr,
      );
      const pinned = { kind: "defer", reason: spec.defers };
      assert.deepEqual(actual, spec.defers === undefined ? expected : pinned);
    });
  });

// A `--repo` the host will not follow is an input error, never an engine failure: the CLI prints
// what Python prints, with no fallback note and no failure marker.
const DENIED: [string, ...string[]][] = [
  ["denied/.."],
  ["denied/sub"],
  ["denied/..", "--full"],
  ["denied/..", "--review-required", "yes"],
];
const unfollowed: [string, ...string[]][] = [
  // Root enters a directory of any mode, so only another user can see the refusal.
  ...(process.getuid?.() === 0 ? [] : DENIED),
  ["loop/.."],
  ["loop"],
  ["l".repeat(300) + "/.."],
  ["file/.."],
  ["file"],
];
for (const [repo, ...rest] of unfollowed)
  void test(`policy reports unfollowable --repo ${repo.slice(0, 12)} ${rest.join(" ")}`, () => {
    boxed({ files: { ...LINKED, file: "" } }, (box) => {
      const closed = join(box.work, "denied");
      fs.symlinkSync("loop", join(box.work, "loop"));
      fs.mkdirSync(closed, { mode: 0 });
      try {
        const argv = ["--repo", repo, ...(rest.length > 0 ? rest : ["--check"])];
        const expected = sameAsOracle(argv, box);
        const given = [...argv];
        const actual = guardDefer(["policy", ...argv], () => engine(argv, box));
        const shape =
          repo === "file" || repo === "loop" ? expected : { kind: "defer", reason: REPO };
        assert.deepEqual(actual, shape);
        assert.deepEqual(argv, given);
      } finally {
        fs.chmodSync(closed, 0o700);
      }
    });
  });

/** The whole CLI, fallback included, against `orch.py`; it must leave no failure marker. */
function sameAsOracle(argv: string[], { sandbox, work, env }: Box): SelectionResult {
  const state = join(sandbox, "state");
  fs.mkdirSync(state);
  const vars = { ...env, XDG_STATE_HOME: state, AO_ENGINE: "ts", AO_PYTHON_CLI: orch };
  const options = { cwd: work, encoding: "utf8", env: vars } as const;
  const main = new URL("../../native.ts", import.meta.url).pathname;
  const binary = process.env.AO_TEST_RELEASE ?? "";
  const [command, first] = binary === "" ? [process.execPath, [main]] : [binary, []];
  const run = spawnSync(command, [...first, "policy", ...argv], options);
  const oracle = spawnSync("python3", [orch, "policy", ...argv], {
    ...options,
    env: { ...vars, AO_ENGINE: "python" },
  });
  assert.equal(oracle.status, 2, oracle.stderr);
  assert.ok(oracle.stderr.includes("is not a directory"), oracle.stderr);
  const texts = [oracle.status, oracle.stdout, oracle.stderr];
  assert.deepEqual([run.status, run.stdout, run.stderr], texts);
  assert.deepEqual(fs.readdirSync(state, { recursive: true }), []);
  return { kind: "handled", exitCode: oracle.status, stdout: oracle.stdout, stderr: oracle.stderr };
}

type Call = (...args: unknown[]) => unknown;
/** Runs `body` while `seen` observes each call of one `node:fs` function, after its real answer. */
function observing(
  name: "statSync" | "readFileSync",
  seen: (path: string) => void,
  body: () => void,
) {
  const host = fs as unknown as Record<string, Call>;
  const original = host[name] as Call;
  mock.method(host, name, (...args: unknown[]) => {
    try {
      return original(...args);
    } finally {
      seen(String(args[0]));
    }
  });
  syncBuiltinESMExports();
  try {
    body();
  } finally {
    mock.restoreAll();
    syncBuiltinESMExports();
  }
}

const CHECK = ["--repo", ".", "--check"];

// Python would wait for a writer, so the oracle does not run; the engine must not open the pipe.
void test("policy does not open a local catalog that is a pipe", () => {
  boxed({ files: LINKED }, (box) => {
    const pipe = join(box.sandbox, "catalog.local.yaml");
    assert.equal(spawnSync("mkfifo", [pipe]).status, 0);
    const opened: string[] = [];
    observing(
      "readFileSync",
      (path) => void opened.push(path),
      () => {
        // A writer keeps a wrong open from blocking the test.
        const writer = fs.openSync(pipe, "r+");
        try {
          assert.deepEqual(engine(CHECK, box), { kind: "defer", reason: CATALOG });
        } finally {
          fs.closeSync(writer);
        }
      },
    );
    assert.ok(!opened.includes(pipe));
  });
});

void test("policy --check stats no link target outside the checkout", () => {
  const files = { ...policy("- Review: [a](out) [b](../../x) [c](guide.md)"), "guide.md": "" };
  boxed({ files }, (box) => {
    fs.writeFileSync(join(box.sandbox, "x"), "");
    fs.symlinkSync("../x", join(box.work, "out"));
    const expected = python(CHECK, box);
    const stats: string[] = [];
    observing(
      "statSync",
      (path) => void stats.push(path),
      () => {
        assert.deepEqual(engine(CHECK, box), expected);
      },
    );
    assert.ok(stats.includes(join(box.work, "guide.md")), "the probe sees the link checks");
    assert.ok(!stats.includes(join(box.work, "out")), "a link out of the checkout");
    assert.ok(!stats.includes(join(box.sandbox, "x")), "a path out of the checkout");
  });
});

void test("policy --check keeps the source it read when another policy file appears", () => {
  const files = {
    "AGENTS.md": "## Orchestration\n- Review: [doc](guide.md)\n",
    ".agents/guide.md": "",
  };
  boxed({ files }, (box) => {
    const expected = python(CHECK, box);
    assert.ok(expected.kind === "handled" && expected.stdout.includes("broken link 'guide.md'"));
    let created = 0;
    observing(
      "readFileSync",
      (path) => {
        if (!path.endsWith("/AGENTS.md")) return;
        fs.writeFileSync(join(box.work, ".agents/orchestration.md"), "- Land: b\n");
        created++;
      },
      () => {
        assert.deepEqual(engine(CHECK, box), expected);
      },
    );
    assert.equal(created, 1);
  });
});

void test("every reason policy --check pins is recorded by name", () => {
  boxed({}, ({ sandbox }) => {
    const state = join(sandbox, "state");
    for (const defer of REASONS)
      recordCall({ XDG_STATE_HOME: state }, ["policy", "--check"], Date.now(), { defer });
    const dir = join(state, "agent-orchestration/engine-calls");
    const rows = fs
      .readdirSync(dir)
      .flatMap((name) => fs.readFileSync(join(dir, name), "utf8").trim().split("\n"))
      .map((line) => (JSON.parse(line) as { defer: string }).defer);
    assert.deepEqual(rows, REASONS);
  });
});
