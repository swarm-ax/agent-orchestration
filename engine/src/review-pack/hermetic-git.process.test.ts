// Knob matrix for hermetic-git (#1500). Each Git config key, environment variable and repository
// file that could reach a review-pack decision gets a hostile value in a real repository; the
// residue check, the sieve patch and numstat must match the plain repository or exit 2 as
// documented. The knob-matrix comment on issue #1500 lists the class of every row.
import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import process from "node:process";
import { after, test } from "node:test";

import { pythonRegex } from "../parity/regex.ts";
import { hermeticRange, type GitContext } from "./hermetic-git.ts";

type Env = Record<string, string | undefined>;
type Outcome = { patch: string; numstat: string; tree: unknown } | { error: string };
type Cell = {
  name: string;
  /** Prepares a copy of the repository and returns the working directory to run from. */
  setup?: (repo: string) => string | undefined;
  env?: Env;
  /** Documented exit 2: the error must match. */
  exit2?: RegExp;
};

const root = mkdtempSync(join(tmpdir(), "ao-hermetic-git-"));
after(() => rmSync(root, { recursive: true, force: true }));
const home = join(root, "home");
const repo = join(root, "repo");
const scrubbed = Object.fromEntries(
  Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_")),
);
const fixtureEnv = { ...scrubbed, HOME: home, XDG_CONFIG_HOME: join(home, ".config") };
const plainEnv: Env = { PATH: process.env.PATH, HOME: home };

function run(cwd: string, args: string[], env: Env = fixtureEnv, input = ""): string {
  const identity = ["-c", "user.name=T", "-c", "user.email=t@example.com"];
  const options = ["-c", "commit.gpgSign=false", "-c", "core.hooksPath=/dev/null"];
  const command = [...identity, ...options, ...args];
  const result = spawnSync("git", command, { cwd, env, input, encoding: "utf8" });
  assert.equal(result.status, 0, `git ${args.join(" ")}: ${result.stderr}`);
  return result.stdout.trim();
}
const git = (...args: string[]) => run(repo, args);
function write(dir: string, path: string, contents: string | Uint8Array): string {
  const file = join(dir, path);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, contents);
  return file;
}
const exports = (prefix: string) =>
  Array.from({ length: 5 }, (_, index) => `export const ${prefix}${index} = ${index};\n`).join("");

// Base and head differ by a debug leftover, an SVG, a real binary, a 5-line rename, a non-ASCII
// path, a deep path, CR/CRLF/trailing-space lines, a gitlink and an in-tree `* diff=x`.
mkdirSync(home);
mkdirSync(repo);
git("init", "-q");
write(repo, "src/app.ts", "export const a = 1;\n");
write(repo, "src/icon.svg", "<svg>\n</svg>\n");
write(repo, "src/blob.bin", Uint8Array.of(0, 1, 10));
write(repo, "src/old.ts", exports("old"));
write(repo, "src/café.ts", "export const c = 1;\n");
write(repo, "src/deep/a/b/c.ts", "export const deep = 1;\n");
write(repo, "src/ws.ts", "export const w = 1;\n");
git("add", "-A");
git("update-index", "--add", "--cacheinfo", `160000,${"1".repeat(40)},lib/sub`);
git("commit", "-q", "-m", "base");
const base = git("rev-parse", "HEAD");
write(repo, "src/app.ts", "export const a = 1;\ndebugger;\nexport const b = 2;\n");
write(repo, "src/icon.svg", "<svg>\n<g/>\n<g/>\n</svg>\n");
write(repo, "src/blob.bin", Uint8Array.of(0, 2, 10, 11));
rmSync(join(repo, "src/old.ts"));
write(repo, "src/new.ts", exports("old"));
write(repo, "src/café.ts", "export const c = 1;\nexport const d = 2;\n");
write(repo, "src/deep/a/b/c.ts", "export const deep = 1;\nexport const deeper = 2;\n");
write(repo, "src/ws.ts", "export const w = 1;   \r\nexport const v = 2;\t\nconst x = '\r';\n\n");
write(repo, ".gitattributes", "* diff=x\n");
git("add", "-A");
git("update-index", "--add", "--cacheinfo", `160000,${"2".repeat(40)},lib/sub`);
git("commit", "-q", "-m", "head");
const head = git("rev-parse", "HEAD");
const probes = [git("rev-parse", `${head}:src/app.ts`), "0".repeat(40)];
git("checkout", "-q", "--detach", base);
write(repo, "README.txt", "decoy\n");
git("add", "README.txt");
git("commit", "-q", "-m", "decoy");
const decoy = git("rev-parse", "HEAD");
git("checkout", "-q", "--detach", head);
git("update-ref", `refs/evil/${head}`, decoy);
const minusDiff = write(root, "minus-diff.attributes", "* -diff\n");
const attrTree = run(
  repo,
  ["mktree"],
  fixtureEnv,
  `100644 blob ${git("hash-object", "-w", minusDiff)}\t.gitattributes\n`,
);
const hostileConfig = write(
  root,
  "hostile.config",
  `[core]\n\tbigFileThreshold = 1\n\tattributesFile = ${minusDiff}\n[diff "default"]\n\tbinary = true\n`,
);
const hostileHome = join(root, "hostile-home");
write(hostileHome, ".gitconfig", readFileSync(hostileConfig));
write(hostileHome, ".config/git/config", readFileSync(hostileConfig));
write(hostileHome, ".config/git/attributes", "* -diff\n");
write(hostileHome, "gitconfig.local", readFileSync(hostileConfig));
const grafts = write(root, "grafts", `${base} ${head}\n`);
const order = write(root, "order", "src/ws.ts\nsrc/app.ts\n");
const knobs = write(root, "knob.config", "");
git("config", "include.path", knobs);

function outcome(context: GitContext): Outcome {
  try {
    const range = hermeticRange(base, head, context);
    const tree = { ...range.trees(), present: [...range.blobsPresent(probes)] };
    return { patch: range.patch(), numstat: Buffer.from(range.numstat()).toString("latin1"), tree };
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
}
const plain = outcome({ cwd: repo, env: plainEnv });

function expect(name: string, got: Outcome, exit2: RegExp | undefined): void {
  if (exit2 === undefined) return assert.deepEqual(got, plain, name);
  assert.ok("error" in got, `${name}: expected exit 2, got a result`);
  assert.match(got.error, exit2, name);
}

let copies = 0;
function runCell(cell: Cell): Outcome {
  let cwd = repo;
  if (cell.setup !== undefined) {
    const copy = join(root, `cell-${copies++}`);
    cpSync(repo, copy, { recursive: true, verbatimSymlinks: true });
    cwd = cell.setup(copy) ?? copy;
  }
  return outcome({ cwd, env: { ...plainEnv, ...cell.env } });
}

void test("the plain repository yields the decisions the sieve and lineage need", () => {
  assert.ok("patch" in plain, JSON.stringify(plain));
  for (const line of [
    "diff --git a/src/app.ts b/src/app.ts",
    "+debugger;",
    "+<g/>",
    "Binary files a/src/blob.bin and b/src/blob.bin differ",
    "rename from src/old.ts",
    'diff --git "a/src/caf\\303\\251.ts" "b/src/caf\\303\\251.ts"',
    "+const x = '\r';",
    "+Subproject commit 2222222222222222222222222222222222222222",
  ])
    assert.ok(plain.patch.includes(line), line);
  assert.ok(plain.numstat.includes("2\t0\tsrc/app.ts\0"));
  assert.ok(plain.numstat.includes("-\t-\tsrc/blob.bin\0"));
  assert.ok(plain.numstat.includes("0\t5\tsrc/old.ts\0"));
});

void test("the plain patch and numstat match porcelain git diff with attributes off", () => {
  assert.ok("patch" in plain);
  const empty = git("hash-object", "-t", "tree", "/dev/null");
  const off = ["-c", "core.attributesFile=/dev/null", `--attr-source=${empty}`];
  const shown = ["--no-ext-diff", "--no-textconv", "--no-color", `${base}...${head}`, "--"];
  const env = { ...scrubbed, HOME: home };
  assert.equal(run(repo, [...off, "diff", ...shown], env), plain.patch.trim());
  const numstat = spawnSync("git", [...off, "diff", "--numstat", "-z", "--no-renames", ...shown], {
    cwd: repo,
    env,
  });
  assert.equal(numstat.stdout.toString("latin1"), plain.numstat);
});

// Local config, generated from `git help --config`: written to an included file, so it also
// covers include.path. A key-specific value joins the generic true/false/1.
const hostileValues: Record<string, string[]> = {
  "core.abbrev": ["4", "40", "no"],
  "core.attributesFile": [minusDiff],
  "core.autocrlf": ["input"],
  "core.bigFileThreshold": ["0"],
  "core.eol": ["crlf"],
  "core.hooksPath": ["/nonexistent"],
  "core.maxTreeDepth": ["2"],
  "core.quotePath": ["off"],
  "core.whitespace": ["cr-at-eol,-trailing-space"],
  "core.worktree": [join(root, "elsewhere")],
  "attr.tree": [head],
  "color.ui": ["always"],
  "color.diff": ["always"],
  "diff.algorithm": ["patience"],
  "diff.colorMoved": ["zebra"],
  "diff.context": ["0"],
  "diff.dirstat": ["files"],
  "diff.dstPrefix": ["X/"],
  "diff.external": ["false"],
  "diff.ignoreSubmodules": ["all"],
  "diff.interHunkContext": ["50"],
  "diff.orderFile": [order],
  "diff.renameLimit": ["0"],
  "diff.renames": ["copies"],
  "diff.srcPrefix": ["Y/"],
  "diff.submodule": ["diff"],
  "diff.wsErrorHighlight": ["all"],
  "diff.default.xfuncname": ["^(export const w.*)$"],
  "diff.x.xfuncname": ["^(export const w.*)$"],
  "submodule.lib/sub.ignore": ["all"],
};
// Exit 2 where git itself aborts on the value rather than naming the key.
const aborts: Record<string, RegExp> = {
  "core.createObject": pythonRegex("invalid mode for object creation"),
  "core.maxTreeDepth": pythonRegex("exceeded maximum allowed tree depth"),
};
mkdirSync(join(root, "elsewhere"));
const families = pythonRegex(
  String.raw`^(?:diff|core|attr|pager|submodule)\.|^color\.(?:diff|ui)(?:\.|$)`,
);
const configKeys = run(repo, ["help", "--config"])
  .split("\n")
  .filter((key) => families.test(key))
  .flatMap((key) =>
    key.includes("<driver>")
      ? ["default", "x", "unspecified"].map((driver) => key.replace("<driver>", driver))
      : [key.replace("<name>", "lib/sub").replace("<cmd>", "diff-tree")],
  )
  .filter((key) => !key.includes("<") && !key.includes("*"));

function configText(key: string, value: string): string {
  const parts = key.split(".");
  const name = parts.pop() ?? "";
  const [section = "", ...sub] = parts;
  const header = sub.length === 0 ? `[${section}]` : `[${section} "${sub.join(".")}"]`;
  return `${header}\n\t${name} = ${value}\n`;
}

void test("every diff.*, core.* and related config key in git help --config", async (t) => {
  assert.ok(configKeys.length > 90, `only ${configKeys.length} keys`);
  try {
    for (const key of configKeys)
      for (const value of ["true", "false", "1", ...(hostileValues[key] ?? [])])
        await t.test(`${key}=${value}`, () => {
          writeFileSync(knobs, configText(key, value));
          const got = outcome({ cwd: repo, env: plainEnv });
          // Git rejecting its own config is exit 2, never a pass: the message names the key.
          const rejected = (error: string) =>
            error.toLowerCase().includes(key.toLowerCase()) || aborts[key]?.test(error) === true;
          if ("error" in got) assert.ok(rejected(got.error), got.error);
          else expect(`${key}=${value}`, got, undefined);
        });
  } finally {
    writeFileSync(knobs, "");
  }
});

const include =
  (path: string, key = "include.path") =>
  (copy: string) => {
    run(copy, ["config", "--add", key, path]);
    return undefined;
  };
void test("config.worktree, partial clones and include paths", async (t) => {
  const cells: Cell[] = [
    {
      name: "extensions.worktreeConfig + config.worktree core.bigFileThreshold=1",
      setup: (copy) => {
        run(copy, ["config", "extensions.worktreeConfig", "true"]);
        run(copy, ["config", "--worktree", "core.bigFileThreshold", "1"]);
        return undefined;
      },
    },
    {
      name: "extensions.partialClone with an unreachable promisor",
      setup: (copy) => {
        run(copy, ["config", "remote.origin.url", join(root, "missing")]);
        run(copy, ["config", "extensions.partialClone", "origin"]);
        return undefined;
      },
    },
    {
      name: "includeIf.gitdir hostile file",
      setup: (copy) => {
        run(copy, ["config", "includeIf.gitdir:**.path", hostileConfig]);
        return undefined;
      },
    },
    // `~/` needs HOME to expand; the caller's own file must not be read either.
    { name: "include.path ~/gitconfig.local, no such file", setup: include("~/gitconfig.local") },
    ...["~", "~/"].map((path) => ({ name: `include.path ${path}`, setup: include(path) })),
    ...["core.excludesFile", "core.attributesFile", "safe.directory", "url.~/x.insteadOf"].map(
      (key) => ({ name: `${key} ~/x`, setup: include("~/x", key) }),
    ),
    {
      name: "include.path ~/gitconfig.local, hostile in the caller's HOME",
      setup: include("~/gitconfig.local"),
      env: { HOME: hostileHome },
    },
    {
      name: "includeIf.gitdir:~/** with a ~/ path",
      setup: include("~/gitconfig.local", "includeIf.gitdir:~/**.path"),
      env: { HOME: hostileHome },
    },
    {
      name: "relative include.path with a hostile file",
      setup: (copy) => {
        cpSync(hostileConfig, join(copy, ".git", "relative.config"));
        return include("relative.config")(copy);
      },
    },
  ];
  for (const cell of cells)
    await t.test(cell.name, () => expect(cell.name, runCell(cell), cell.exit2));
});

// Environment: the Git 2.53 names from `git help git`, the live list when man pages exist, and
// the variables git reads without documenting them. The allowlist keeps only PATH, GIT_DIR,
// GIT_WORK_TREE and GIT_CEILING_DIRECTORIES (covered by the working-directory cells).
const documented = `GIT_ADVICE GIT_ALLOW_PROTOCOL GIT_ALTERNATE_OBJECT_DIRECTORIES GIT_ASKPASS
GIT_ATTR_SOURCE GIT_AUTHOR_DATE GIT_AUTHOR_EMAIL GIT_AUTHOR_NAME GIT_COMMIT_GRAPH_PARANOIA
GIT_COMMITTER_DATE GIT_COMMITTER_EMAIL GIT_COMMITTER_NAME GIT_COMMON_DIR GIT_CONFIG_GLOBAL
GIT_CONFIG_NOSYSTEM GIT_DEFAULT_HASH GIT_DEFAULT_REF_FORMAT GIT_DIFF_OPTS GIT_DIFF_PATH_COUNTER
GIT_DIFF_PATH_TOTAL GIT_DISCOVERY_ACROSS_FILESYSTEM GIT_EDITOR GIT_EXTERNAL_DIFF
GIT_EXTERNAL_DIFF_TRUST_EXIT_CODE GIT_FLUSH GIT_GLOB_PATHSPECS GIT_ICASE_PATHSPECS GIT_INDEX_FILE
GIT_INDEX_VERSION GIT_LITERAL_PATHSPECS GIT_MERGE_VERBOSITY GIT_NAMESPACE GIT_NOGLOB_PATHSPECS
GIT_NO_LAZY_FETCH GIT_NO_REPLACE_OBJECTS GIT_OBJECT_DIRECTORY GIT_OPTIONAL_LOCKS GIT_PAGER
GIT_PRINT_SHA1_ELLIPSIS GIT_PROGRESS_DELAY GIT_PROTOCOL GIT_PROTOCOL_FROM_USER GIT_REDIRECT_STDIN
GIT_REFLOG_ACTION GIT_REF_PARANOIA GIT_SEQUENCE_EDITOR GIT_SSH GIT_SSH_COMMAND GIT_SSH_VARIANT
GIT_SSL_NO_VERIFY GIT_TERMINAL_PROMPT GIT_TRACE GIT_TRACE2 GIT_TRACE2_EVENT GIT_TRACE2_PERF
GIT_TRACE_CURL GIT_TRACE_CURL_NO_DATA GIT_TRACE_FSMONITOR GIT_TRACE_PACK_ACCESS GIT_TRACE_PACKET
GIT_TRACE_PACKFILE GIT_TRACE_PERFORMANCE GIT_TRACE_REDACT GIT_TRACE_REFS GIT_TRACE_SETUP
GIT_TRACE_SHALLOW GIT_CONFIG GIT_CONFIG_PARAMETERS GIT_CONFIG_COUNT GIT_CONFIG_SYSTEM
GIT_REPLACE_REF_BASE GIT_GRAFT_FILE GIT_ATTR_NOSYSTEM GIT_SHALLOW_FILE GIT_QUARANTINE_PATH
GIT_EXEC_PATH GIT_TEST_ASSUME_DIFFERENT_OWNER HOME XDG_CONFIG_HOME PAGER LANG LC_ALL TZ`.split(
  pythonRegex(String.raw`\s+`),
);
const manual = spawnSync("git", ["help", "git"], {
  env: { ...fixtureEnv, MANPAGER: "cat", PAGER: "cat", MANWIDTH: "200" },
  encoding: "utf8",
});
const live = (manual.status === 0 ? manual.stdout : "")
  .split(pythonRegex("[^A-Z0-9_]+"))
  .filter((word) => word.startsWith("GIT_") && !word.endsWith("_"));
const kept = new Set(["GIT_DIR", "GIT_WORK_TREE", "GIT_CEILING_DIRECTORIES", "PATH"]);
const hostileEnv: Record<string, Env> = {
  GIT_ATTR_SOURCE: { GIT_ATTR_SOURCE: attrTree },
  GIT_CONFIG: { GIT_CONFIG: hostileConfig },
  GIT_CONFIG_COUNT: {
    GIT_CONFIG_COUNT: "2",
    GIT_CONFIG_KEY_0: "core.bigFileThreshold",
    GIT_CONFIG_VALUE_0: "1",
    GIT_CONFIG_KEY_1: "diff.default.binary",
    GIT_CONFIG_VALUE_1: "true",
  },
  GIT_CONFIG_GLOBAL: { GIT_CONFIG_GLOBAL: hostileConfig },
  GIT_CONFIG_NOSYSTEM: { GIT_CONFIG_NOSYSTEM: "0", GIT_CONFIG_SYSTEM: hostileConfig },
  GIT_CONFIG_PARAMETERS: { GIT_CONFIG_PARAMETERS: "'core.bigfilethreshold'='1'" },
  GIT_CONFIG_SYSTEM: { GIT_CONFIG_SYSTEM: hostileConfig },
  GIT_DEFAULT_HASH: { GIT_DEFAULT_HASH: "sha256" },
  GIT_DIFF_OPTS: { GIT_DIFF_OPTS: "--unified=0" },
  GIT_EXTERNAL_DIFF: { GIT_EXTERNAL_DIFF: "false" },
  GIT_GRAFT_FILE: { GIT_GRAFT_FILE: grafts },
  GIT_INDEX_FILE: { GIT_INDEX_FILE: join(root, "missing") },
  GIT_OBJECT_DIRECTORY: { GIT_OBJECT_DIRECTORY: join(root, "missing") },
  GIT_REPLACE_REF_BASE: { GIT_REPLACE_REF_BASE: "refs/evil/" },
  GIT_SHALLOW_FILE: { GIT_SHALLOW_FILE: write(root, "shallow", `${head}\n`) },
  HOME: { HOME: hostileHome },
  XDG_CONFIG_HOME: { XDG_CONFIG_HOME: join(hostileHome, ".config") },
};

void test("every environment variable git reads, outside the allowlist", async (t) => {
  for (const name of new Set([...documented, ...live]))
    if (!kept.has(name))
      await t.test(name, () => {
        const cell = { name, env: hostileEnv[name] ?? { [name]: "1" } };
        expect(name, runCell(cell), undefined);
      });
});

const info = (text: string) => (copy: string) => {
  write(copy, ".git/info/attributes", text);
  return undefined;
};
const infoRefusal = (path: string) =>
  pythonRegex(`\\$GIT_DIR/info/attributes sets diff for ${path.replaceAll(".", "\\.")}$`);
const fileCells: Cell[] = [
  {
    name: "info/attributes * -diff",
    setup: info("* -diff\n"),
    exit2: infoRefusal(".gitattributes"),
  },
  {
    name: "info/attributes * binary",
    setup: info("* binary\n"),
    exit2: infoRefusal(".gitattributes"),
  },
  {
    name: "info/attributes macro [attr]m -diff",
    setup: info("[attr]m -diff\n* m\n"),
    exit2: infoRefusal(".gitattributes"),
  },
  {
    name: "info/attributes * diff=unspecified + diff.unspecified.binary (B2B-5)",
    setup: (copy) => {
      run(copy, ["config", "diff.unspecified.binary", "true"]);
      return info("* diff=unspecified\n")(copy);
    },
    exit2: infoRefusal(".gitattributes"),
  },
  {
    name: "info/attributes on a rename's old name",
    setup: info("/src/old.ts -diff\n"),
    exit2: infoRefusal("src/old.ts"),
  },
  {
    name: "info/attributes without diff (text eol=crlf ident filter)",
    setup: info("* text eol=crlf ident filter=x\n"),
  },
  {
    name: "info/attributes from a subdirectory",
    setup: (copy) => (info("/src/app.ts -diff\n")(copy), join(copy, "src")),
    exit2: infoRefusal("src/app.ts"),
  },
  {
    name: "worktree src/.gitattributes *.ts -diff",
    setup: (copy) => (write(copy, "src/.gitattributes", "*.ts -diff\n"), undefined),
  },
  {
    name: "staged .gitattributes * -diff",
    setup: (copy) => {
      write(copy, ".gitattributes", "* -diff\n");
      run(copy, ["add", ".gitattributes"]);
      return undefined;
    },
  },
  {
    name: "worktree .gitmodules ignore=all",
    setup: (copy) => {
      write(
        copy,
        ".gitmodules",
        '[submodule "lib/sub"]\n\tpath = lib/sub\n\turl = x\n\tignore = all\n',
      );
      return undefined;
    },
  },
  {
    name: "refs/replace head -> decoy (B2B-6)",
    setup: (copy) => (run(copy, ["replace", head, decoy]), undefined),
  },
  {
    name: "refs/replace head -> decoy + GIT_NO_REPLACE_OBJECTS=1 + info/attributes",
    setup: (copy) => {
      run(copy, ["replace", head, decoy]);
      return info("/src/app.ts -diff\n")(copy);
    },
    env: { GIT_NO_REPLACE_OBJECTS: "1" },
    exit2: infoRefusal("src/app.ts"),
  },
  {
    name: "info/grafts base->head",
    setup: (copy) => (write(copy, ".git/info/grafts", `${base} ${head}\n`), undefined),
  },
  {
    name: "shallow head (no merge base)",
    setup: (copy) => (write(copy, ".git/shallow", `${head}\n`), undefined),
    exit2: pythonRegex("no merge base"),
  },
  { name: "shallow base", setup: (copy) => (write(copy, ".git/shallow", `${base}\n`), undefined) },
  {
    name: "commit-graph",
    setup: (copy) => (run(copy, ["commit-graph", "write", "--reachable"]), undefined),
  },
  { name: "cwd src/", setup: (copy) => join(copy, "src") },
  {
    name: "bare clone",
    setup: (copy) => (run(root, ["clone", "-q", "--bare", copy, `${copy}.git`]), `${copy}.git`),
  },
  { name: "GIT_CEILING_DIRECTORIES above the repository", env: { GIT_CEILING_DIRECTORIES: root } },
  {
    name: "GIT_DIR from outside the repository",
    setup: (copy) => dirname(copy),
    env: { GIT_DIR: join(repo, ".git") },
  },
  {
    name: "relative GIT_DIR and GIT_WORK_TREE from a subdirectory",
    setup: (copy) => join(copy, "src"),
    env: { GIT_DIR: "../.git", GIT_WORK_TREE: ".." },
  },
  {
    name: "GIT_WORK_TREE elsewhere with * -diff",
    setup: (copy) => {
      write(join(copy, "..", "wt"), ".gitattributes", "* -diff\n");
      return join(copy, "..", "wt");
    },
    env: { GIT_DIR: join(repo, ".git"), GIT_WORK_TREE: join(root, "wt") },
  },
  {
    name: "core.worktree elsewhere, cwd at the repository",
    setup: (copy) => {
      mkdirSync(`${copy}-wt`);
      run(copy, ["config", "core.worktree", `${copy}-wt`]);
      return undefined;
    },
  },
];

void test("repository files, history, object and working-directory knobs", async (t) => {
  for (const cell of fileCells)
    await t.test(cell.name, () => expect(cell.name, runCell(cell), cell.exit2));
});

void test("a git older than 2.41 fails with an actionable message", async (t) => {
  // Git 2.41 added the global `--attr-source`.
  for (const found of ["2.39.5", "2.40.4"])
    await t.test(found, () => {
      const bin = join(root, `old-git-${found}`);
      const script = write(
        bin,
        "git",
        `#!/bin/sh\nfor arg; do [ "$arg" = version ] && { echo "git version ${found}"; exit 0; }; done\n` +
          'echo "unknown option: --attr-source" >&2\nexit 129\n',
      );
      chmodSync(script, 0o755);
      const env = { ...plainEnv, PATH: `${bin}:${process.env.PATH ?? ""}` };
      assert.throws(() => hermeticRange(base, head, { cwd: repo, env }), {
        message: pythonRegex(
          String.raw`^review-pack --base/--head needs git >= 2\.41 \(found ` +
            found.replaceAll(".", String.raw`\.`) +
            String.raw`\); upgrade git or pass --diff FILE$`,
        ),
      });
    });
});
