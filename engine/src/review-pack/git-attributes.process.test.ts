import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";

import { PROCESS_HANG_TIMEOUT_MS } from "../../tooling/process-timeout.fixture.ts";
import { pythonRegex } from "../parity/regex.ts";
import { openStateStore } from "../state-store/entry.ts";

const cli = fileURLToPath(new URL("../cli.ts", import.meta.url));
const exports = (prefix: string, count: number) =>
  Array.from({ length: count }, (_, index) => `export const ${prefix}${index} = ${index};\n`).join(
    "",
  );

type Outcome = {
  status: number | null;
  blockers: string[];
  lineage: string | undefined;
  prodLoc: number | undefined;
};
const expected: Outcome = {
  status: 1,
  blockers: ["debug-leftover src/app.ts"],
  lineage: "inferred",
  prodLoc: 16,
};

// A pull request with 16 production lines: +2 (one a debug leftover), +2 SVG lines, a changed real
// binary (a NUL byte: 0 lines by content), a 5-line rename (10 lines, as renames are not
// detected), +1 line in a non-ASCII path and the 1-line gitattributes file under test.
function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "orch-review-pack-attributes-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const cwd = join(root, "repo");
  mkdirSync(cwd);
  const git = (...args: string[]) => {
    const result = spawnSync(
      "git",
      [
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@example.com",
        "-c",
        "commit.gpgsign=false",
      ].concat(["-c", "core.hooksPath=/dev/null", ...args]),
      { cwd, encoding: "utf8" },
    );
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  const write = (path: string, contents: string | Uint8Array) => {
    mkdirSync(dirname(join(cwd, path)), { recursive: true });
    writeFileSync(join(cwd, path), contents);
  };
  git("init", "-q");
  git("config", "maintenance.auto", "false");
  git("config", "gc.auto", "0");
  write("src/app.ts", "export const a = 1;\n");
  write("src/icon.svg", "<svg>\n</svg>\n");
  write("src/blob.bin", Uint8Array.of(0, 1, 10));
  write("src/old.ts", exports("old", 5));
  write("src/café.ts", "export const c = 1;\n");
  git("add", "-A");
  git("commit", "-q", "-m", "base");
  const base = git("rev-parse", "HEAD");
  // The pull request adds `attributes` to the tree and stays checked out, as in a review.
  const head = (attributes: string, file = ".gitattributes") => {
    git("checkout", "-q", "--detach", base);
    write("src/app.ts", "export const a = 1;\ndebugger;\nexport const b = 2;\n");
    write("src/icon.svg", "<svg>\n<g/>\n<g/>\n</svg>\n");
    write("src/blob.bin", Uint8Array.of(0, 2, 10, 11));
    rmSync(join(cwd, "src", "old.ts"));
    write("src/new.ts", exports("old", 5));
    write("src/café.ts", "export const c = 1;\nexport const d = 2;\n");
    write(file, `${attributes}\n`);
    git("add", "-A");
    git("commit", "-q", "-m", attributes);
    return git("rev-parse", "HEAD");
  };
  const stateDb = join(root, "state.sqlite");
  openStateStore(stateDb, { nowMs: 1 }).close();
  const file = (name: string, text: string) => {
    writeFileSync(join(root, name), text);
    return join(root, name);
  };
  const review = (sha: string, env: Record<string, string> = {}, dir = cwd) => {
    const { AO_NO_DAEMON: _daemon, AO_ENGINE: _engine, ...rest } = process.env;
    const flags = ["--repo", "owner/repo", "--pr", "9", "--state-db", stateDb];
    return spawnSync(
      process.execPath,
      [cli, "review-pack", "--base", base, "--head", sha, ...flags, "--sieve-only", "--json"],
      { cwd: dir, encoding: "utf8", env: { ...rest, ...env }, timeout: PROCESS_HANG_TIMEOUT_MS },
    );
  };
  const outcome = (result: ReturnType<typeof review>): Outcome => {
    const json = JSON.parse(result.stdout) as {
      blockers: { rule: string; file?: string }[];
      lineage?: { status: string; metrics?: { prodLoc: number } };
    };
    return {
      status: result.status,
      blockers: json.blockers.map((finding) => `${finding.rule} ${String(finding.file)}`),
      lineage: json.lineage?.status,
      prodLoc: json.lineage?.metrics?.prodLoc,
    };
  };
  return { cwd, git, head, file, review, outcome };
}

void test("review-pack counts and sieves the same lines whatever the gitattributes", (t) => {
  const { cwd, git, head, file, review, outcome } = fixture(t);
  const plain = head("# plain");
  const outcomes: Record<string, Outcome> = { plain: outcome(review(plain)) };
  const tree: [string, string?][] = [
    ["* -diff"],
    ["* binary"],
    ["* diff=svg"],
    ["*.bin diff"],
    ["* text eol=crlf linguist-generated merge=ours"],
    ["*.ts -diff", "src/.gitattributes"],
  ];
  git("config", "diff.svg.binary", "true");
  for (const [attributes, path] of tree)
    outcomes[`${path ?? ".gitattributes"}: ${attributes}`] = outcome(
      review(head(attributes, path)),
    );
  // Global and system settings (an attributes file, renames, quoted and relative paths) on `plain`.
  git("checkout", "-q", "--detach", plain);
  const settings = (scope: string, attributes: string) =>
    `[core]\n\tattributesFile = ${file(`${scope}.attributes`, attributes)}\n\tquotePath = true\n` +
    "[diff]\n\trenames = copies\n\trelative = true\n";
  const empty = file("empty.gitconfig", "");
  outcomes["global: * -diff"] = outcome(
    review(plain, { GIT_CONFIG_GLOBAL: file("global", settings("global", "* -diff\n")) }),
  );
  outcomes["system: * binary"] = outcome(
    review(plain, {
      GIT_CONFIG_GLOBAL: empty,
      GIT_CONFIG_SYSTEM: file("system", settings("system", "* binary\n")),
    }),
  );
  writeFileSync(join(cwd, ".git", "info", "attributes"), "* text\n");
  outcomes["info: * text"] = outcome(review(plain));
  const labels = Object.keys(outcomes);
  assert.deepEqual(outcomes, Object.fromEntries(labels.map((label) => [label, expected])));
  // Git cannot drop $GIT_DIR/info/attributes, so a `diff` attribute there stops the command: also
  // for a root-anchored pattern run from a subdirectory, and for the old path of a rename.
  writeFileSync(join(cwd, ".git", "info", "attributes"), "* text\n");
  assert.deepEqual(outcome(review(plain)), expected);
  for (const [path, dir] of [
    ["src/app.ts", "src"],
    ["src/old.ts", "."],
  ] as const) {
    writeFileSync(join(cwd, ".git", "info", "attributes"), `/${path} -diff\n`);
    const refused = review(plain, {}, join(cwd, dir));
    assert.equal(refused.status, 2, `${path}: ${refused.stdout}`);
    assert.match(refused.stderr, pythonRegex(String.raw`info/attributes.* for `), path);
    assert.ok(refused.stderr.includes(path), refused.stderr);
  }
});

void test("every git process of review-pack with lineage is hermetic, starts and writes nothing", (t) => {
  const { cwd, git, head, file, review, outcome } = fixture(t);
  const plain = head("# plain");
  const root = dirname(cwd);
  const ran = join(root, "witness.log");
  const witness = file("witness", `#!/bin/sh\necho "$0 $*" >> '${ran}'\n`);
  chmodSync(witness, 0o755);
  // A `git` on PATH logs HOME, GIT_INDEX_FILE and the first two options of every git process.
  const logs = mkdtempSync(join(tmpdir(), "orch-review-pack-logs-"));
  t.after(() => rmSync(logs, { recursive: true, force: true }));
  const calls = join(logs, "calls.log");
  const events = join(logs, "trace2.json");
  const real = spawnSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).stdout.trim();
  mkdirSync(join(root, "trap"));
  const trap = join(root, "trap", "git");
  writeFileSync(
    trap,
    `#!/bin/sh\nprintf '%s|%s|%s %s\\n' "\${HOME-unset}" "\${GIT_INDEX_FILE-unset}" "$1" "$2" >> '${calls}'\n` +
      `GIT_TRACE2_EVENT='${events}' exec '${real}' "$@"\n`,
  );
  chmodSync(trap, 0o755);
  // Repository and caller settings that would start a program or need the index.
  for (const key of ["core.fsmonitor", "diff.external", "core.pager", "filter.x.clean"])
    git("config", key, witness);
  writeFileSync(join(cwd, ".git", "info", "attributes"), "* filter=x\n");
  writeFileSync(join(cwd, ".git", "index"), "garbage");
  mkdirSync(join(root, "tmp"));
  // The repository, its cwd, the state store's directory and TMPDIR: nothing in `root` changes.
  const tree = () =>
    [".", ...readdirSync(root, { recursive: true, encoding: "utf8" }).sort()].map((name) => {
      const stat = lstatSync(join(root, name), { bigint: true });
      return `${name} ${stat.mode} ${stat.size} ${stat.mtimeNs} ${stat.ctimeNs}`;
    });
  const before = tree();
  const trace = join(root, "trace.txt");
  const result = review(plain, {
    PATH: `${dirname(trap)}:${process.env.PATH ?? ""}`,
    TMPDIR: join(root, "tmp"),
    GIT_EXTERNAL_DIFF: witness,
    GIT_PAGER: witness,
    GIT_CONFIG_PARAMETERS: `'core.fsmonitor'='${witness}'`,
    GIT_TRACE: trace,
  });
  assert.deepEqual(outcome(result), expected);
  assert.deepEqual(tree(), before);
  assert.equal(existsSync(ran), false, readFileSync(calls, "utf8"));
  assert.equal(existsSync(trace), false);
  assert.ok(!readFileSync(events, "utf8").includes('"event":"child_start"'));
  // One pinned range for the sieve patch and the lineage numstat: version, rev-parse, cat-file,
  // merge-base, diff-tree --name-only, check-attr, the patch and numstat, all hermetic.
  const lines = readFileSync(calls, "utf8").trimEnd().split("\n");
  assert.deepEqual(
    lines,
    Array.from({ length: 8 }, () => "/dev/null||--no-pager --no-replace-objects"),
  );
});

void test("review-pack names the Git it needs instead of Git's unknown-option error", (t) => {
  const { head, file, review } = fixture(t);
  const plain = head("# plain");
  const real = spawnSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).stdout.trim();
  // A Git 2.39 stand-in: it reports that version and refuses --attr-source, as Git before 2.41 does.
  const fake = file(
    "git",
    [
      "#!/bin/sh",
      'for arg; do case "$arg" in version) echo "git version 2.39.5 (Apple Git-154)"; exit 0 ;; esac; done',
      'for arg; do case "$arg" in --attr-source*) echo "unknown option: $arg" >&2; exit 129 ;; esac; done',
      `exec '${real}' "$@"`,
    ].join("\n"),
  );
  chmodSync(fake, 0o755);
  const result = review(plain, { PATH: `${dirname(fake)}:${process.env.PATH ?? ""}` });
  assert.equal(result.status, 2, result.stdout);
  const message = String.raw`review-pack --base/--head needs git >= 2\.41 \(found 2\.39\.5\); upgrade git or pass --diff FILE`;
  assert.match(result.stderr, pythonRegex(message));
});

void test(
  "review-pack refuses a non-UTF-8 path with a local diff driver",
  { skip: process.platform === "win32" },
  (t) => {
    const { cwd, git, review } = fixture(t);
    const name = Buffer.from("bad\xff.txt", "latin1");
    writeFileSync(Buffer.concat([Buffer.from(cwd + "/"), name]), "changed\n");
    git("add", "-A");
    git("commit", "-qm", "binary path");
    writeFileSync(
      join(cwd, ".git/info/attributes"),
      Buffer.concat([name, Buffer.from(" diff=custom\n")]),
    );
    const result = review(git("rev-parse", "HEAD"));
    assert.equal(result.status, 2, result.stderr);
    assert.ok(result.stderr.includes("sets diff"), result.stderr);
  },
);
