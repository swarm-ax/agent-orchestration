import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import {
  chmodSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";

import { PROCESS_HANG_TIMEOUT_MS } from "../../../tooling/process-timeout.fixture.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { capFixture } from "./cap-landing-fixture.test.ts";
export { findings, ref } from "./full-range-fixture.process.test.ts";

export const cases = [
  "ordinary",
  "driver",
  "filter",
  "renormalize",
  "attributes differ",
  "missing online",
  "missing offline",
] as const;
export type Scenario = (typeof cases)[number];

const quote = (s: string) => "'" + s.replaceAll("'", "'\"'\"'") + "'";
const read = (path: string) => (existsSync(path) ? readFileSync(path, "utf8") : "");

function installScript(path: string, body: string): void {
  writeFileSync(path, "#!/bin/sh\nset -eu\n" + body, { mode: 0o755 });
}

function addPromisor(fx: ReturnType<typeof capFixture>, remote: string, reachable: boolean) {
  execFileSync("git", ["clone", "-q", "--bare", "--no-hardlinks", fx.repo, remote], {
    env: fx.env,
    timeout: PROCESS_HANG_TIMEOUT_MS,
  });
  for (const key of ["uploadpack.allowFilter", "uploadpack.allowAnySHA1InWant"])
    fx.git("--git-dir", remote, "config", key, "true");
  const blob = fx.git("rev-parse", fx.base + ":README.md");
  renameSync(fx.repo + "/.git/objects/" + blob.slice(0, 2) + "/" + blob.slice(2), remote + ".blob");
  fx.git("config", "core.repositoryformatversion", "1");
  fx.git("config", "extensions.partialClone", "lazy");
  fx.git("config", "remote.lazy.url", "file://" + remote + (reachable ? "" : ".offline"));
  fx.git("config", "remote.lazy.promisor", "true");
  fx.git("config", "remote.lazy.partialclonefilter", "blob:none");
}

function history(fx: ReturnType<typeof capFixture>, scenario: Scenario, merged: boolean) {
  const overlapping = ["driver", "filter", "renormalize", "attributes differ"].includes(scenario);
  const edit = (files: Record<string, string>, mode?: number) => {
    for (const [path, body] of Object.entries(files)) writeFileSync(join(fx.repo, path), body);
    if (mode !== undefined) chmodSync(join(fx.repo, "README.md"), mode);
    fx.git("add", "--", ...Object.keys(files));
    fx.git("commit", "-qm", "edit");
    return fx.git("rev-parse", "HEAD");
  };
  // The executable bit makes the raw patch probe inconclusive on the effectful histories.
  const mode = scenario === "ordinary" ? undefined : 0o755;
  const oldHead = edit({ "README.md": "feature\n" }, mode);
  fx.git("checkout", "-q", "--detach", fx.base);
  const attributes: Record<string, string> =
    scenario === "attributes differ" ? { ".gitattributes": "README.md merge=fixture\n" } : {};
  const newBase = overlapping
    ? edit({ "README.md": "upstream\n", ...attributes })
    : fx.commit("upstream");
  let newHead = edit(
    {
      "README.md": overlapping ? "upstream\nfeature\n" : "feature\n",
      "feat.txt": "feature change\n",
    },
    mode,
  );
  if ((scenario === "driver" && !merged) || scenario.startsWith("missing"))
    newHead = fx.commit("extra.ts");
  if (merged) {
    const tree = fx.git("rev-parse", newHead + "^{tree}");
    newHead = fx.git("commit-tree", tree, "-p", oldHead, "-p", newBase, "-m", "integrate");
    fx.git("checkout", "-q", "--detach", newHead);
  }
  fx.git("update-ref", "refs/remotes/origin/main", newBase);
  return { oldHead, newBase, newHead };
}

function configureEffects(
  fx: ReturnType<typeof capFixture>,
  scenario: Scenario,
  run: string,
  effectLog: string,
) {
  const at = join(fx.repo, ".git");
  const real = join(run, "checkout", ".git");
  const effect = (name: string, command: string) =>
    installScript(
      join(at, "fixture-" + name),
      `printf '%s\\n' ${name} >> ${quote(effectLog)}\n${command}\n`,
    );
  if (scenario === "driver" || scenario === "attributes differ") {
    effect("driver", 'exec git merge-file --union "$1" "$2" "$3"');
    fx.git("config", "merge.fixture.driver", quote(join(real, "fixture-driver")) + " %A %O %B");
    if (scenario === "driver") fx.git("config", "merge.default", "fixture");
  }
  if (scenario === "filter" || scenario === "renormalize") {
    effect("clean", "exec tr -d '\\r'");
    effect("smudge", scenario === "filter" ? "exec sed 's/$/\\r/'" : "exec cat");
    for (const name of ["clean", "smudge"])
      fx.git("config", "filter.fixture." + name, quote(join(real, "fixture-" + name)));
    fx.git("config", "filter.fixture.required", "true");
    fx.git("config", "merge.renormalize", "true");
    writeFileSync(join(at, "info", "attributes"), "README.md filter=fixture\n");
  }
}

type TraceEvent = {
  event: string;
  sid: string;
  argv?: string[];
  name?: string;
};

function effectsCounts(events: readonly TraceEvent[], effects: readonly string[]) {
  const git = events.filter((entry) => entry.event === "start").map((entry) => entry.argv ?? []);
  const commands = events.filter((entry) => entry.event === "cmd_name").map((entry) => entry.name);
  return {
    git,
    mergeTree: commands.filter((name) => name === "merge-tree").length,
    remerge: git.filter((argv) => argv.includes("--remerge-diff")).length,
    fetch: commands.filter((name) => name === "fetch").length,
    driver: effects.filter((name) => name === "driver").length,
    clean: effects.filter((name) => name === "clean").length,
    smudge: effects.filter((name) => name === "smudge").length,
  };
}

function inventory(root: string) {
  const files = new Map<string, string>();
  for (const name of readdirSync(root, { recursive: true, encoding: "utf8" }).sort()) {
    const path = join(root, name);
    const stat = lstatSync(path);
    if (!stat.isFile()) continue;
    files.set(
      name,
      stat.mode + ":" + createHash("sha256").update(readFileSync(path)).digest("hex"),
    );
  }
  return files;
}

const LOOSE = pythonRegex(String.raw`\.git/objects/[a-f0-9]{2}/`);
const LOCK = pythonRegex(String.raw`\.lock(?:\.|$)`);
const SCRATCH_OBJECT = pythonRegex(String.raw`/[a-f0-9]{2}/[a-f0-9]+$`);

function changes(before: Map<string, string>, after: Map<string, string>) {
  const changed = [...new Set([...before.keys(), ...after.keys()])].filter(
    (p) => before.get(p) !== after.get(p),
  );
  const objects = changed.filter((p) => LOOSE.test(p));
  const packs = changed.filter((p) => p.includes("/.git/objects/pack/"));
  const locks = changed.filter((p) => LOCK.test(p));
  const writes = changed.filter(
    (p) => !objects.includes(p) && !packs.includes(p) && !locks.includes(p),
  );
  return { objects, packs, locks, writes };
}

export function assertEffectBudget(
  actual: Pick<ReturnType<typeof effectsCounts>, "driver" | "clean" | "smudge">,
  oracle: typeof actual,
): void {
  for (const kind of ["driver", "clean", "smudge"] as const)
    assert.ok(
      actual[kind] <= oracle[kind],
      `${kind}: engine ran ${actual[kind]}, Python ran ${oracle[kind]}`,
    );
}

export function capEffects(
  t: TestContext,
  scenario: Scenario,
  merged = false,
  correction = true,
): ReturnType<typeof buildFixture> {
  return buildFixture(t, scenario, merged, correction);
}

function buildFixture(t: TestContext, scenario: Scenario, merged: boolean, correction: boolean) {
  const fx = capFixture(t, {
    max_rounds: 1,
    on_cap: "final-review",
    post_cap_fix_review: correction ? "once" : "never",
  });
  const dir = dirname(fx.ledger);
  const run = join(dir, "run");
  const trace = join(dir, "trace.jsonl");
  const effectLog = join(dir, "effects");
  const objectLog = join(dir, "scratch-objects");
  const bin = join(dir, "bin");
  const home = join(run, "home");
  const repo = join(run, "checkout");
  mkdirSync(bin);
  const realGit = execFileSync("/bin/sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
  installScript(
    join(bin, "git"),
    `
export GIT_TRACE2_EVENT=${quote(trace)}
set +u
case " $* " in
  *" merge-tree "*|*" --remerge-diff "*)
    rc=0
    ${quote(realGit)} "$@" || rc=$?
    for store in "$GIT_OBJECT_DIRECTORY" "$PWD/objects" "$PWD/.git/objects"; do
      case "$store" in
        ${quote(join(run, "tmp"))}/*)
          if test -d "$store"; then find "$store" -type f >> ${quote(objectLog)}; fi ;;
      esac
    done
    exit "$rc" ;;
esac
exec ${quote(realGit)} "$@"
`,
  );
  fx.git("config", "protocol.allow", "never");
  fx.git("config", "protocol.file.allow", "always");
  const coords = history(fx, scenario, merged);
  configureEffects(fx, scenario, run, effectLog);
  if (scenario.startsWith("missing"))
    addPromisor(fx, join(dir, "lazy.git"), scenario === "missing online");
  const env = {
    ...fx.env,
    HOME: home,
    TMPDIR: join(run, "tmp"),
    XDG_CONFIG_HOME: join(home, ".config"),
    XDG_STATE_HOME: join(home, "state"),
    GIT_CONFIG_NOSYSTEM: "1",
    PATH: bin + ":" + fx.env.PATH,
    AO_LEDGER_INDEX: "0",
    AO_NO_DAEMON: "1",
  };
  function reset() {
    rmSync(run, { recursive: true, force: true });
    mkdirSync(env.TMPDIR, { recursive: true });
    for (const name of ["checkout", "home", "state"])
      cpSync(join(dir, name), join(run, name), { recursive: true });
    assert.deepEqual(
      inventory(repo),
      inventory(fx.repo),
      "both runs begin with the same checkout bytes and modes",
    );
  }
  function observe<T>(invoke: () => T) {
    for (const file of [trace, effectLog, objectLog]) rmSync(file, { force: true });
    const before = inventory(run);
    const result = invoke();
    const effects = read(effectLog).split("\n").filter(Boolean);
    const events = read(trace)
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as TraceEvent);
    const scratch = [...new Set(read(objectLog).split("\n").filter(Boolean))];
    const scratchObjects = scratch.filter((p) => SCRATCH_OBJECT.test(p));
    const scratchPacks = scratch.filter((p) => p.includes("/pack/"));
    return {
      result,
      counts: effectsCounts(events, effects),
      events,
      effects,
      scratchObjects,
      scratchPacks,
      ...changes(before, inventory(run)),
    };
  }
  return { fx, ...coords, run, repo, env, reset, observe };
}

const holder = `
import os, sqlite3, sys
path = sys.argv[1]
db = sqlite3.connect(path, isolation_level=None)
os.chmod(path, 0o600)
db.executescript("CREATE TABLE guard(id INTEGER PRIMARY KEY CHECK(id=1)); INSERT INTO guard VALUES(1); PRAGMA user_version=1")
db.execute("BEGIN IMMEDIATE")
print("held", flush=True)
sys.stdin.readline()
db.close()
`;

export async function withWriter<T>(
  box: { repo: string; ledger: string; env: NodeJS.ProcessEnv },
  call: () => T,
): Promise<T> {
  const child = spawn("python3", ["-c", holder, box.ledger + ".reviews.lock.sqlite"], {
    cwd: box.repo,
    env: box.env,
    stdio: ["pipe", "pipe", "inherit"],
    timeout: PROCESS_HANG_TIMEOUT_MS,
  });
  const closed = once(child, "close");
  try {
    const ready = await Promise.race([
      once(child.stdout, "data").then(([data]: unknown[]) => String(data)),
      closed.then(() => ""),
    ]);
    assert.equal(ready, "held\n");
    return call();
  } finally {
    child.stdin.end("\n");
    const [code] = (await closed) as [number | null];
    assert.equal(code, 0);
  }
}

if (import.meta.main) {
  void test("the two replay inputs have different effective merge attributes", (t) => {
    const box = capEffects(t, "attributes differ");
    box.reset();
    const values = [box.oldHead, box.newBase].map((sha) =>
      execFileSync("git", ["check-attr", "--source=" + sha, "merge", "--", "README.md"], {
        cwd: box.repo,
        env: box.env,
        encoding: "utf8",
        timeout: PROCESS_HANG_TIMEOUT_MS,
      }).trim(),
    );
    assert.deepEqual(values, ["README.md: merge: unspecified", "README.md: merge: fixture"]);
  });

  void test("an extra real driver execution trips the effect budget", (t) => {
    const box = capEffects(t, "driver");
    function replay() {
      const result = spawnSync("git", ["merge-tree", "--write-tree", box.newBase, box.oldHead], {
        cwd: box.repo,
        env: box.env,
        timeout: PROCESS_HANG_TIMEOUT_MS,
        encoding: "utf8",
      });
      assert.ifError(result.error);
      assert.equal(result.status, 0, result.stderr);
    }
    box.reset();
    const control = box.observe(replay);
    box.reset();
    const mutant = box.observe(() => {
      replay();
      replay();
    });
    assert.equal(control.counts.driver, 1);
    assert.equal(mutant.counts.mergeTree, control.counts.mergeTree + 1);
    assert.throws(() => assertEffectBudget(mutant.counts, control.counts), {
      message: "driver: engine ran 2, Python ran 1",
    });
  });
}
