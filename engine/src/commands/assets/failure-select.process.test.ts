import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";

import { pythonRegex } from "../../parity/regex.ts";
import { runFailureCommand } from "./entry-failure-cmd.ts";

const SKILL = join(import.meta.dirname, "../../../../skills/agent-orchestration");
const ORCH = join(SKILL, "scripts/orch.py");
const VERSION =
  pythonRegex(String.raw`^  version: "([^"]+)"`, "m").exec(
    readFileSync(join(SKILL, "SKILL.md"), "utf8"),
  )?.[1] ?? "";
const ASSETS = [
  "version: 1",
  "preferences:",
  "  refusal:",
  "    retries: 0",
  "    patterns:",
  "      '*':",
  "        - '^policy_block$'",
  "providers:",
  "  - id: sample",
  "    status: ok",
  "",
].join("\n");
const SELECT = "--available sample:model";
const REFUSAL = "finish_reason=policy_block";
const NOW = "2026-06-15T12:00:00Z";

function fixture(root: string) {
  const home = join(root, "home");
  const repo = join(root, "checkout");
  const state = join(home, ".local/state/agent-orchestration");
  const assetsPath = join(home, "assets.yaml");
  const ledger = join(home, "ledger.jsonl");
  mkdirSync(state, { recursive: true });
  mkdirSync(join(repo, ".agents"), { recursive: true });
  execFileSync("git", ["init", "-q", repo], {
    env: { ...process.env, HOME: home, GIT_CONFIG_NOSYSTEM: "1" },
  });
  writeFileSync(join(state, "host-id"), "0123456789abcdef0123456789abcdef\n", { mode: 0o600 });
  writeFileSync(
    join(repo, ".agents/orchestration.md"),
    "# Orchestration\n\n- Repo-name: sample-repo\n",
  );
  writeFileSync(assetsPath, ASSETS);
  const env = {
    HOME: home,
    PATH: process.env.PATH,
    LANG: "C.UTF-8",
    AGENT_ORCHESTRATION_ASSETS: assetsPath,
  };
  return {
    home,
    ledger,
    env: { cwd: repo, assetsPath, env, skillVersion: VERSION, durable: false },
  };
}

type Case = {
  args: string[];
  prepare?: (box: ReturnType<typeof fixture>) => void;
  result: RegExp;
  message?: string;
  repoFlag?: string;
  code?: number;
  nativeError?: boolean;
  dryRun?: boolean;
  replay?: boolean;
  blankPath?: string;
};

const ROW_KEY = pythonRegex("^[0-9a-f]{32}\\Z");

function snapshot(path: string): unknown[] {
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8")
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const { idempotency_key: key, ...row } = JSON.parse(line) as Record<string, unknown>;
      assert.match(String(key), ROW_KEY);
      return row;
    });
}

function compare(t: TestContext, c: Case): void {
  const root = mkdtempSync(join(tmpdir(), "ao-failure-select-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const [py, ts] = [fixture(join(root, "py")), fixture(join(root, "ts"))];
  c.prepare?.(py);
  c.prepare?.(ts);
  const assets = readFileSync(py.env.assetsPath, "utf8");
  const args = (box: typeof py, message: string) => [
    message,
    "--ref",
    "item-1",
    "--role",
    "implementer",
    "--ledger",
    box.ledger,
    c.repoFlag ?? "--repo",
    box.env.cwd,
    "--now",
    NOW,
    "--provider",
    "sample",
    "--run-id",
    "run-1",
    ...c.args,
    ...(c.dryRun === true ? ["--dry-run"] : []),
  ];
  const check = (message: string) => {
    const oracle = spawnSync("python3", ["-I", "-B", ORCH, "failure", ...args(py, message)], {
      cwd: py.env.cwd,
      env: py.env.env,
      encoding: "utf8",
    });
    assert.ifError(oracle.error);
    assert.equal(oracle.status, c.code ?? 0, oracle.stderr);
    assert.match(oracle.stdout + oracle.stderr, c.result);
    const result = runFailureCommand(args(ts, message), ts.env);
    assert.equal(readFileSync(ts.env.assetsPath, "utf8"), assets);
    assert.equal(readFileSync(py.env.assetsPath, "utf8"), assets);
    if (c.nativeError === true) {
      assert.equal(result.status, "handled", JSON.stringify(result));
      assert.equal(result.exitCode, 1);
      assert.ok(result.stdout.includes("--known regex"));
      assert.equal(result.stderr, "");
      return;
    }
    assert.equal(result.status, "handled", JSON.stringify(result));
    assert.equal(result.exitCode, oracle.status);
    if (c.blankPath !== undefined) {
      assert.equal(oracle.stdout, "");
      assert.ok(
        oracle.stderr.trimEnd().endsWith(`orch_cli._EmptyPathOption: ('select', '${c.blankPath}')`),
      );
      assert.equal(
        result.stdout,
        `error: ${c.blankPath} requires a non-empty path\n` +
          "action: rerun failure with --select set to the arguments of the original select call\n",
      );
      assert.equal(result.stderr, "");
    } else {
      assert.equal(result.stdout, oracle.stdout);
      assert.equal(result.stderr, oracle.stderr);
    }
    assert.deepEqual(snapshot(ts.ledger), snapshot(py.ledger));
  };
  check(c.message ?? REFUSAL);
  if (c.replay === true) {
    const before = [readFileSync(ts.ledger), readFileSync(py.ledger)];
    check("different failure text");
    assert.deepEqual([readFileSync(ts.ledger), readFileSync(py.ledger)], before);
  }
  const noWrite = c.code === 1 || c.code === 2 || c.dryRun === true || c.nativeError === true;
  assert.equal(snapshot(ts.ledger).length, noWrite ? 0 : 1);
  if (noWrite)
    assert.deepEqual(
      readdirSync(ts.home).filter((name) => name.includes(".lock")),
      [],
    );
}

const cases: Record<string, Case> = {
  "switch prints the original arguments and excludes the failed provider": {
    args: ["--select=" + SELECT],
    result: pythonRegex(
      String.raw`action: run orch.py select --available sample:model --role implementer --exclude-provider sample`,
    ),
    replay: true,
  },
  "prefix, quoted words, existing exclusions, and roles survive a dry run": {
    args: [
      "--select",
      "python3 'scripts/orch.py' select " +
        SELECT +
        " --role reviewer --exclude-provider other --reason \"it's deliberate\" --paths 'two words' src\\ file",
      "--full",
      "--long-running",
    ],
    result: pythonRegex(
      String.raw`--role reviewer --exclude-provider other --reason 'it'"'"'s deliberate' --paths 'two words' 'src file' --role implementer --exclude-provider sample, then follow its action line to dispatch the candidate in a fresh child`,
    ),
    dryRun: true,
  },
  "long selection is shortened in compact output": {
    args: ["--select", SELECT + " --reason '" + "🌱".repeat(140) + "'"],
    result: pythonRegex(
      String.raw`rerun this failure call with the same --run-id and --full to print the select command excluding sample`,
    ),
    dryRun: true,
  },
  "compact limit counts Unicode code points": {
    args: ["--select", SELECT + " --reason '" + "🌱".repeat(85) + "'"],
    result: pythonRegex("action: run orch.py select"),
    dryRun: true,
  },
  "select accepts abbreviated options and preserves an override receipt key": {
    args: ["--select=--over sample:model@high --reas manual --idempotency-key retry"],
    result: pythonRegex(
      "action: run orch.py select --over sample:model@high --reas manual --idempotency-key retry",
    ),
    dryRun: true,
  },
  "missing required arguments is an error before any write": {
    args: ["--select=--role reviewer"],
    result: pythonRegex(
      String.raw`error: --select must hold the original select arguments, including --available`,
    ),
    code: 1,
  },
  "unterminated quotes are reported before any write": {
    args: ["--select", SELECT + " --reason '"],
    result: pythonRegex(String.raw`error: --select: No closing quotation`),
    code: 1,
  },
  "dangling escapes are reported before any write": {
    args: ["--select", SELECT + " \\"],
    result: pythonRegex(String.raw`error: --select: No escaped character`),
    code: 1,
  },
  "non-refusal ignores malformed original arguments": {
    args: ["--select", "'"],
    message: "worker crashed",
    result: pythonRegex(String.raw`^log: `, "m"),
  },
  "the checkout alias is accepted on the refusal path": {
    args: ["--select=" + SELECT],
    repoFlag: "--repo-dir",
    result: pythonRegex(String.raw`action: run orch.py select`),
  },
};

for (const [name, c] of Object.entries(cases)) await test(name, (t) => compare(t, c));

const ARGPARSE_ERROR = pythonRegex("argument --select: expected one argument");
const INVALID_SELECTION = pythonRegex("error: --select must hold the original select arguments");
const EMPTY_PATH = pythonRegex("_EmptyPathOption:");

const regressionCases: Record<string, Case> = {
  "F1 outer idempotency flag is not a selection value": {
    args: ["--select", "--idempotency-key=one --available sample:model"],
    result: ARGPARSE_ERROR,
    code: 2,
  },
  "F1 outer short help is not a selection value": {
    args: ["--select", "-hx --available sample:model"],
    result: ARGPARSE_ERROR,
    code: 2,
  },
  "F2 ambiguous long option is not an available value": {
    args: ["--select=--available '--a=x y'"],
    result: INVALID_SELECTION,
    code: 1,
  },
  "F2 double dash with an attached value is not an available value": {
    args: ["--select=--available '--=a b'"],
    result: INVALID_SELECTION,
    code: 1,
  },
  "F2 short help in a value slot is an argparse error before help": {
    args: ["--select=--available '-h bar'"],
    result: INVALID_SELECTION,
    code: 1,
  },
  "F3 a public nested ref URL is preserved": {
    args: ["--select=" + SELECT + " --ref https://example.invalid/café?tracking=demo"],
    result: pythonRegex("action: run orch.py select"),
  },
  "F4 a nested path with only Unicode whitespace keeps the path error": {
    args: ["--select=" + SELECT + " --paths src '\u00a0'"],
    result: EMPTY_PATH,
    code: 1,
    blankPath: "--paths",
  },
  "F4 Unicode digits and whitespace in coordination preserve the original value": {
    args: ["--select=" + SELECT + " --coordination '\u00a0+٠_𝟚\u00a0'"],
    result: pythonRegex("action: run orch.py select"),
  },
  "non-blank Unicode paths survive nested validation": {
    args: ["--select=" + SELECT + " --paths 'src/café' 'tests/東京'"],
    result: pythonRegex("action: run orch.py select"),
  },
  "an invalid bracketed ref URL stops before the lock": {
    args: ["--select=" + SELECT + " --ref http://[broken/item"],
    result: INVALID_SELECTION,
    code: 1,
  },
  "a URL is sanitized for validation and preserved in the retry": {
    args: ["--select=" + SELECT + " --ref https://github.com/example/project/pull/1?view=files"],
    result: pythonRegex("action: run orch.py select"),
  },
  "attached help argument is rejected": {
    args: ["--select=" + SELECT + " --help=yes"],
    result: INVALID_SELECTION,
    code: 1,
  },
  "actual nested help retains Python's help output and refuses to write": {
    args: ["--select=" + SELECT + " -hx"],
    result: pythonRegex("usage: orch.py select"),
    code: 1,
  },
  "F5 empty path takes precedence over an earlier unknown flag": {
    args: ["--select=" + SELECT + " --bad-flag --assets ''"],
    result: EMPTY_PATH,
    code: 1,
    blankPath: "--assets",
  },
};

for (const [name, c] of Object.entries(regressionCases)) await test(name, (t) => compare(t, c));

function writeCatalog(box: ReturnType<typeof fixture>): void {
  const catalog = "models: []\nrefusal_patterns:\n  '*': [custom_block]\n";
  const local = "models: []\nrefusal_patterns:\n  '*': [local_block]\n";
  writeFileSync(join(box.env.cwd, "café.yaml"), catalog);
  writeFileSync(join(box.home, "catalog.local.yaml"), local);
  const nested = join(box.home, "catalogs", "nested");
  mkdirSync(nested, { recursive: true });
  writeFileSync(join(box.home, "catalogs", "catalog.yaml"), catalog);
  symlinkSync(nested, join(box.env.cwd, "linked"));
}

await test("an explicit Unicode catalog supplies refusal patterns before --known", (t) =>
  compare(t, {
    args: ["--catalog", "café.yaml", "--known", "block=>rerun", "--select=" + SELECT],
    message: "finish_reason=custom_block",
    result: pythonRegex("--failure-class refusal"),
    prepare: writeCatalog,
  }));

await test("relative catalog paths follow symlinks and load the overlay beside assets", (t) =>
  compare(t, {
    args: ["--catalog=linked/../catalog.yaml", "--known", "block=>rerun", "--select=" + SELECT],
    message: "finish_reason=local_block",
    result: pythonRegex("--failure-class refusal"),
    prepare: writeCatalog,
  }));

await test("repo Known failures honors leading Python flags and keeps the first match", (t) =>
  compare(t, {
    args: [],
    message: "out of tokens",
    result: pythonRegex("action: retry-cache"),
    prepare: (box) =>
      writeFileSync(
        join(box.env.cwd, ".agents/orchestration.md"),
        "# Orchestration\n\n- Repo-name: sample-repo\n- Known failures: /(?i)(?s)OUT OF TOKENS/ => `retry-cache`; /tokens/ => rerun\n",
      ),
  }));

for (const url of ["http://a℀b.com/x", "http://host／x/y"]) {
  await test(`a nested ref rejects invalid URL authority for ${url}`, (t) =>
    compare(t, {
      args: ["--select=" + SELECT + " --ref " + url],
      result: INVALID_SELECTION,
      code: 1,
    }));
}

for (const [pattern, field] of [
  ["foo)|(?:bar", "foo"],
  ["a)(?:b", "ab"],
] as const) {
  for (const viaCatalog of [false, true]) {
    await test(`unbalanced refusal pattern ${pattern} in ${viaCatalog ? "catalog" : "preferences"}`, (t) =>
      compare(t, {
        args: ["--select=" + SELECT, ...(viaCatalog ? ["--catalog", "refusals.yaml"] : [])],
        message: "finish_reason=" + field,
        result: pythonRegex("--failure-class unknown[^\n]*\naction: retry once"),
        prepare: (box) => {
          if (viaCatalog) {
            writeFileSync(
              join(box.env.cwd, "refusals.yaml"),
              `models: []\nrefusal_patterns:\n  '*': ['${pattern}']\n`,
            );
          } else {
            writeFileSync(box.env.assetsPath, ASSETS.replace("^policy_block$", pattern));
          }
        },
      }));
  }
}

await test("an invalid URL is rejected before nested help", (t) =>
  compare(t, {
    args: ["--select=--help --ref=http://host／x/y"],
    result: INVALID_SELECTION,
    code: 1,
  }));

await test("an ambiguous option before nested help is rejected", (t) =>
  compare(t, {
    args: ["--select=--a=anything --help"],
    result: INVALID_SELECTION,
    code: 1,
  }));

await test("a non-ASCII authority that Python accepts may be sanitized", (t) =>
  compare(t, {
    args: ["--select=" + SELECT + " --ref=https://café.example/item?access_token=example"],
    result: pythonRegex("action: run orch.py select"),
  }));

await test("verbose known patterns handle whitespace, comments, and omitted repeat bounds", (t) =>
  compare(t, {
    args: ["--select=" + SELECT, "--known", "(?x)(?#network) e r{,2} o r # comment=>retry-cache"],
    message: "ERROr",
    result: pythonRegex("action: retry-cache"),
  }));

await test("an escaped newline continues a verbose comment", (t) =>
  compare(t, {
    args: ["--select=" + SELECT, "--known", "(?x)a # c\\\nb=>retry-cache"],
    message: "a",
    result: pythonRegex("action: retry-cache"),
  }));

await test("a trailing backslash in a verbose comment is an invalid escape", (t) =>
  compare(t, {
    args: ["--select=" + SELECT, "--known", "(?x)a # c\\=>rerun"],
    result: pythonRegex(String.raw`bad escape \(end of pattern\) at position 9`),
    code: 1,
  }));

await test("nested unclosed groups report the innermost group", (t) =>
  compare(t, {
    args: ["--select=" + SELECT, "--known", "((a=>rerun"],
    result: pythonRegex(String.raw`missing \), unterminated subpattern at position 1`),
    code: 1,
  }));

for (const pattern of ["(?x)( ?:a)", "((?#)?:a)"]) {
  await test(`trivia inside the group prefix returns a native error ${pattern}`, (t) =>
    compare(t, {
      args: ["--select=" + SELECT, "--known", `${pattern}=>rerun`],
      result: pythonRegex("nothing to repeat"),
      code: 1,
      nativeError: true,
    }));
}

await test("verbose trivia before a quantifier on a literal opening parenthesis is allowed", (t) =>
  compare(t, {
    args: ["--select=" + SELECT, "--known", String.raw`(?x)(\( ?)a=>retry-cache`],
    message: "(a",
    result: pythonRegex("action: retry-cache"),
  }));

await test("invalid --known reports the Python diagnostic before any write", (t) =>
  compare(t, {
    args: ["--select=" + SELECT, "--known", "(?i)😀[unclosed=>rerun"],
    result: pythonRegex("unterminated character set at position 5"),
    code: 1,
  }));

await test("invalid repo known pattern leaves the other rules usable", (t) =>
  compare(t, {
    args: ["--select=" + SELECT],
    message: "cache miss",
    result: pythonRegex("repo Known failures has 1 invalid entry"),
    prepare: (box) =>
      writeFileSync(
        join(box.env.cwd, ".agents/orchestration.md"),
        "# Orchestration\n\n- Repo-name: sample-repo\n- Known failures: /[unclosed/ => rerun; /(?x)c a c h e/ => `retry-cache`\n",
      ),
  }));

await test("verbose refusal patterns match the entire field", (t) =>
  compare(t, {
    args: ["--select=" + SELECT],
    message: "finish_reason=policy_block",
    result: pythonRegex("--failure-class refusal"),
    prepare: (box) =>
      writeFileSync(
        box.env.assetsPath,
        ASSETS.replace(
          "^policy_block$",
          "(?x) p o l i c y _ (?# reason) b l o c k # trailing comment",
        ),
      ),
  }));

await test("a verbose pattern cannot join separated digits into a hexadecimal escape", (t) =>
  compare(t, {
    args: ["--select=" + SELECT, "--known", String.raw`(?x)\x4 1=>rerun`],
    result: pythonRegex(String.raw`incomplete escape \\x4 at position 4`),
    code: 1,
  }));

await test("known patterns accept eight digit Unicode escapes", (t) =>
  compare(t, {
    args: ["--select=" + SELECT, "--known", String.raw`cache \U0001F680=>retry-cache`],
    message: "cache 🚀",
    result: pythonRegex("action: retry-cache"),
  }));

await test("invalid Python escapes in known patterns report the offending character", (t) =>
  compare(t, {
    args: ["--select=" + SELECT, "--known", String.raw`\q=>rerun`],
    result: pythonRegex(String.raw`bad escape \\q at position 0`),
    code: 1,
  }));
