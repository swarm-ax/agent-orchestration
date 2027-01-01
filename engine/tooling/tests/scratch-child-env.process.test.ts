import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import {
  chmodSync,
  existsSync,
  globSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import { signalGroup } from "../../src/lifecycle-supervisor.ts";
import { PROCESS_HANG_TIMEOUT_MS } from "../process-timeout.fixture.ts";
import { SCRATCH_ENV_VARS, tryLock, withScratchDir } from "../scratch-dir.ts";

type CaseRow = {
  name: string;
  env: Record<string, string>;
  cwd: string;
  closed?: string[];
  links?: Record<string, string>;
  owner?: "live" | "dead" | "no-lock" | "deleted";
  absent?: string[];
  root?: string;
  folder?: "new" | "reused";
  marker?: "folder" | "kept";
  error?: string;
};

const repoRoot = resolve(import.meta.dirname, "../../..");
const modulePath = resolve(import.meta.dirname, "../scratch-dir.ts");
const userFolder = `ao-scratch-${String(process.getuid?.())}`;
const OWNER_LOCK = ".owner.lock.sqlite";
const MARKER_NAME = ["AO", "SCRATCH", "MANAGED", "DIR"].join("_");
const FOUR_VARS = ["TMPDIR", "TMP", "TEMP", "AO_TEST_TMPDIR"] as const;
const limit = { timeout: PROCESS_HANG_TIMEOUT_MS };

const cases = JSON.parse(
  readFileSync(join(repoRoot, "tests/fixtures/scratch-child-env.json"), "utf8"),
) as CaseRow[];

function diskTempBase(): string {
  if (process.platform !== "linux") return tmpdir();
  const mounts = readFileSync("/proc/self/mounts", "utf8");
  const isTmpfs = (dir: string) => {
    let deepest = 0;
    let ram = false;
    for (const line of mounts.split("\n")) {
      const [, point = "", type = ""] = line.split(" ");
      if (point.length < deepest) continue;
      if (!`${dir}/`.startsWith(point === "/" ? point : `${point}/`)) continue;
      deepest = point.length;
      ram = type === "tmpfs";
    }
    return ram;
  };
  for (const candidate of ["/var/tmp", "/tmp"]) {
    if (existsSync(candidate) && !isTmpfs(candidate)) return candidate;
  }
  return tmpdir();
}

function setupCaseWorkspace(t: TestContext, row: CaseRow): string {
  const work = mkdtempSync(join(diskTempBase(), "ao-child-env-"));
  const closedDirs: string[] = [];
  t.after(() => {
    for (const dir of closedDirs) {
      if (existsSync(dir)) chmodSync(dir, 0o700);
    }
    rmSync(work, { recursive: true, force: true });
  });
  const expand = (value: string) => value.replaceAll("$W", work);
  for (const rel of ["fixed", "tmp", "sub", "sub/tmp", "ao-scratch/live-evil", "ao-scratch/out"]) {
    mkdirSync(join(work, rel), { recursive: true });
  }
  const liveDir = join(work, "ao-scratch", "live");
  if (row.owner === "live" || row.owner === "dead" || row.owner === "no-lock") {
    mkdirSync(liveDir, { recursive: true });
    if (row.owner === "dead") {
      writeFileSync(join(liveDir, OWNER_LOCK), "");
    } else if (row.owner === "live") {
      const lock = tryLock(join(liveDir, OWNER_LOCK));
      assert.ok(lock !== undefined);
      t.after(() => lock.close());
    }
  }
  for (const [rawLink, rawTarget] of Object.entries(row.links ?? {})) {
    const linkPath = expand(rawLink);
    mkdirSync(dirname(linkPath), { recursive: true });
    symlinkSync(expand(rawTarget), linkPath);
  }
  for (const rawClosed of row.closed ?? []) {
    const closedPath = expand(rawClosed);
    mkdirSync(closedPath, { recursive: true });
    chmodSync(closedPath, 0o500);
    closedDirs.push(closedPath);
  }
  return work;
}

const caseRunnerScript = `
import { withScratchDir } from ${JSON.stringify(modulePath)};
const names = ["TMPDIR", "TMP", "TEMP", "AO_TEST_TMPDIR", "AO_SCRATCH_MANAGED_DIR"];
const snap = () => Object.fromEntries(names.map((k) => [k, process.env[k] ?? null]));
const before = snap();
const inside = await withScratchDir("t-", 0, (path) => ({ path, env: snap() }));
const after = snap();
console.log(JSON.stringify({ before, inside, after }));
`;

for (const row of cases) {
  await test(`case table: ${row.name}`, limit, (t) => {
    const work = setupCaseWorkspace(t, row);
    const expand = (value: string) => value.replaceAll("$W", work);
    const childEnv: NodeJS.ProcessEnv = { PATH: process.env.PATH };
    for (const [k, v] of Object.entries(row.env)) childEnv[k] = expand(v);
    const result = spawnSync(process.execPath, ["--input-type=module", "-e", caseRunnerScript], {
      cwd: expand(row.cwd),
      env: childEnv,
      encoding: "utf8",
    });
    for (const rawAbsent of row.absent ?? []) {
      assert.equal(existsSync(expand(rawAbsent)), false, `path must stay absent: ${rawAbsent}`);
    }
    if (row.error !== undefined) {
      assert.notEqual(result.status, 0, result.stdout);
      const expectedErr = expand(row.error);
      assert.ok(result.stderr.includes(expectedErr), result.stderr);
      if (row.owner === "dead" || row.owner === "no-lock" || row.owner === "deleted") {
        assert.ok(
          result.stderr.includes(
            `error: ${expectedErr} has no live owner; action: unset ${MARKER_NAME}, AO_TEST_TMPDIR, TMPDIR, TMP and TEMP, then run again`,
          ),
          result.stderr,
        );
      }
      return;
    }
    assert.equal(result.status, 0, result.stderr);
    const parsed = JSON.parse(result.stdout.trim()) as {
      before: Record<string, string | null>;
      inside: { path: string; env: Record<string, string | null> };
      after: Record<string, string | null>;
    };
    const opened = parsed.inside.path;
    assert.equal(isAbsolute(opened), true, opened);
    const expectedRoot = expand(row.root ?? "");
    if (row.folder === "new") {
      assert.equal(basename(dirname(opened)), userFolder);
      assert.equal(dirname(dirname(opened)), expectedRoot);
    } else {
      assert.equal(dirname(opened), expectedRoot);
    }
    for (const key of FOUR_VARS) {
      assert.equal(parsed.inside.env[key], opened, `${key} must equal opened folder`);
    }
    if (row.marker === "folder") {
      assert.equal(parsed.inside.env[MARKER_NAME], opened);
    } else {
      assert.equal(parsed.inside.env[MARKER_NAME], childEnv[MARKER_NAME] ?? null);
    }
    assert.deepEqual(parsed.after, parsed.before);
  });
}

await test("rule 3: only scratch-dir.ts contains the marker name in non-test engine/tooling files", () => {
  const engineRoot = resolve(import.meta.dirname, "../..");
  const files = globSync("tooling/**/*", {
    cwd: engineRoot,
    exclude: ["**/node_modules/**", "**/*.test.*", "**/*.process.test.*", "**/fixtures/**"],
    withFileTypes: true,
  })
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name));
  const matches = files
    .filter((file) => readFileSync(file, "utf8").includes(MARKER_NAME))
    .map((file) => file.slice(engineRoot.length + 1).replaceAll("\\", "/"))
    .sort();
  assert.deepEqual(matches, ["tooling/scratch-dir.ts"]);
  assert.deepEqual([...SCRATCH_ENV_VARS], [...FOUR_VARS, MARKER_NAME]);
});

await test("environment is restored after success, error, and nested withScratchDir", async (t) => {
  const work = mkdtempSync(join(diskTempBase(), "ao-restore-"));
  t.after(() => rmSync(work, { recursive: true, force: true }));
  const saved = SCRATCH_ENV_VARS.map((k) => [k, process.env[k]] as const);
  t.after(() => {
    for (const [k, v] of saved) {
      if (v === undefined) Reflect.deleteProperty(process.env, k);
      else process.env[k] = v;
    }
  });
  process.env["AO_TEST_TMPDIR"] = work;
  process.env["TMPDIR"] = "/outer/tmpdir";
  process.env["TMP"] = "/outer/tmp";
  process.env["TEMP"] = "/outer/temp";
  Reflect.deleteProperty(process.env, MARKER_NAME);
  const snap = () => Object.fromEntries(SCRATCH_ENV_VARS.map((k) => [k, process.env[k]]));
  const before = snap();

  await withScratchDir("outer-", 0, async (outerPath) => {
    for (const k of SCRATCH_ENV_VARS) assert.equal(process.env[k], outerPath);
    await withScratchDir("inner-", 0, (innerPath) => {
      assert.equal(dirname(innerPath), outerPath);
      for (const k of FOUR_VARS) assert.equal(process.env[k], innerPath);
      assert.equal(process.env[MARKER_NAME], outerPath);
    });
    for (const k of SCRATCH_ENV_VARS) assert.equal(process.env[k], outerPath);
  });
  assert.deepEqual(snap(), before);

  await assert.rejects(
    withScratchDir("err-", 0, (path) => {
      assert.equal(process.env["TMPDIR"], path);
      throw new Error("boom");
    }),
    /boom/u,
  );
  assert.deepEqual(snap(), before);
});

await test(
  "options.root opens a locked watched folder under the given root and cleans on SIGKILL",
  limit,
  async (t) => {
    const outer = mkdtempSync(join(diskTempBase(), "ao-root-opt-"));
    const overrideRoot = join(outer, "override");
    const ignoredRoot = join(outer, "ignored");
    mkdirSync(overrideRoot);
    mkdirSync(ignoredRoot);
    t.after(() => rmSync(outer, { recursive: true, force: true }));
    const script = `
    import { withScratchDir } from ${JSON.stringify(modulePath)};
    await withScratchDir("r-", 0, async (path) => {
      console.log(path);
      await new Promise(() => undefined);
    }, { root: ${JSON.stringify(overrideRoot)} });
  `;
    const child = spawn(process.execPath, ["--input-type=module", "-e", script], {
      detached: true,
      env: { ...process.env, AO_TEST_TMPDIR: ignoredRoot, [MARKER_NAME]: "" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    t.after(() => child.kill("SIGKILL"));
    const [chunk] = (await once(child.stdout, "data")) as [Buffer];
    const opened = chunk.toString().trim();
    assert.equal(dirname(opened), join(overrideRoot, userFolder));
    assert.equal(existsSync(join(opened, OWNER_LOCK)), true);
    assert.equal(signalGroup(Number(child.pid), "SIGKILL"), true);
    await once(child, "exit");
    while (existsSync(opened)) await delay(20);
    assert.equal(existsSync(join(ignoredRoot, userFolder)), false);
  },
);

await test(
  "options.root inside AO_SCRATCH_MANAGED_DIR enforces rule 9 for missing, dead, and live owners",
  limit,
  (t) => {
    const outer = mkdtempSync(join(diskTempBase(), "ao-root-rule9-"));
    t.after(() => rmSync(outer, { recursive: true, force: true }));
    const runWithRoot = (managed: string, nested: string) =>
      spawnSync(
        process.execPath,
        [
          "--input-type=module",
          "-e",
          `import { withScratchDir } from ${JSON.stringify(modulePath)};
           const names = ["TMPDIR", "TMP", "TEMP", "AO_TEST_TMPDIR", "AO_SCRATCH_MANAGED_DIR"];
           const inside = await withScratchDir("r-", 0, (path) => ({
             path,
             env: Object.fromEntries(names.map((k) => [k, process.env[k] ?? null])),
           }), { root: ${JSON.stringify(nested)} });
           console.log(JSON.stringify(inside));`,
        ],
        {
          env: { PATH: process.env.PATH, [MARKER_NAME]: managed },
          encoding: "utf8",
        },
      );

    const missing = join(outer, "missing");
    const missingNested = join(missing, "nested");
    const missingRes = runWithRoot(missing, missingNested);
    assert.notEqual(missingRes.status, 0);
    assert.ok(
      missingRes.stderr.includes(
        `error: ${missing} has no live owner; action: unset ${MARKER_NAME}, AO_TEST_TMPDIR, TMPDIR, TMP and TEMP, then run again`,
      ),
      missingRes.stderr,
    );
    assert.equal(existsSync(missing), false);

    const noLock = join(outer, "no-lock");
    mkdirSync(noLock);
    const noLockRes = runWithRoot(noLock, join(noLock, "nested"));
    assert.notEqual(noLockRes.status, 0);
    assert.ok(noLockRes.stderr.includes(`error: ${noLock} has no live owner`), noLockRes.stderr);
    assert.equal(existsSync(join(noLock, "nested")), false);

    const dead = join(outer, "dead");
    mkdirSync(dead);
    writeFileSync(join(dead, OWNER_LOCK), "");
    const deadRes = runWithRoot(dead, join(dead, "nested"));
    assert.notEqual(deadRes.status, 0);
    assert.ok(deadRes.stderr.includes(`error: ${dead} has no live owner`), deadRes.stderr);
    assert.equal(existsSync(join(dead, "nested")), false);

    const live = join(outer, "live");
    mkdirSync(live);
    const liveLock = tryLock(join(live, OWNER_LOCK));
    assert.ok(liveLock !== undefined);
    t.after(() => liveLock.close());
    const liveNested = join(live, "nested");
    const liveRes = runWithRoot(live, liveNested);
    assert.equal(liveRes.status, 0, liveRes.stderr);
    const parsed = JSON.parse(liveRes.stdout.trim()) as {
      path: string;
      env: Record<string, string | null>;
    };
    assert.equal(dirname(parsed.path), liveNested);
    for (const key of FOUR_VARS) assert.equal(parsed.env[key], parsed.path);
    assert.equal(parsed.env[MARKER_NAME], live);
    assert.equal(existsSync(parsed.path), false);
  },
);

for (const mode of ["normal", "sigkill"] as const) {
  await test(
    `rule 9: late children stop during ${mode} deletion and leave no recreated folder`,
    limit,
    async (t) => {
      const root = mkdtempSync(join(diskTempBase(), "ao-late-"));
      t.after(() => rmSync(root, { recursive: true, force: true }));
      const ownerScript =
        mode === "normal"
          ? `
            import childProcess from "node:child_process";
            import { readFileSync } from "node:fs";
            import { syncBuiltinESMExports } from "node:module";
            const orig = childProcess.spawnSync;
            childProcess.spawnSync = (...args) => {
              if (args[0] === "/bin/sh" && Array.isArray(args[1]) && String(args[1][1] ?? "").includes("rm -rf")) {
                console.log("DELETING");
                readFileSync(0);
              }
              return orig(...args);
            };
            syncBuiltinESMExports();
            const { withScratchDir } = await import(${JSON.stringify(modulePath)});
            await withScratchDir("own-", 0, (path) => {
              console.log("OPENED " + path);
            });
          `
          : `
            import { withScratchDir } from ${JSON.stringify(modulePath)};
            await withScratchDir("own-", 0, async (path) => {
              console.log("OPENED " + path);
              await new Promise((done) => process.stdin.once("data", done));
            });
          `;
      const lateScript = `
        import { writeFileSync } from "node:fs";
        import { withScratchDir } from ${JSON.stringify(modulePath)};
        await withScratchDir("late-", 0, (path) => {
          writeFileSync(path + "/recreated", "bad");
          console.log("REUSED");
        });
      `;
      const owner = spawn(process.execPath, ["--input-type=module", "-e", ownerScript], {
        detached: true,
        env: { ...process.env, AO_TEST_TMPDIR: root, [MARKER_NAME]: "" },
        stdio: ["pipe", "pipe", "pipe"],
      });
      t.after(() => owner.kill("SIGKILL"));
      const ownerExited = once(owner, "exit");
      let ownerStdout = "";
      owner.stdout.on("data", (b: Buffer) => {
        ownerStdout += b.toString();
      });
      const waitForLine = async (prefix: string) => {
        for (;;) {
          const line = ownerStdout.split("\n").find((l) => l.startsWith(prefix));
          if (line !== undefined) return line;
          await once(owner.stdout, "data");
        }
      };
      const managed = (await waitForLine("OPENED ")).slice("OPENED ".length).trim();
      const lateEnv: NodeJS.ProcessEnv = {
        PATH: process.env.PATH,
        TMPDIR: managed,
        TMP: managed,
        TEMP: managed,
        AO_TEST_TMPDIR: managed,
        [MARKER_NAME]: managed,
      };
      let pausedWatcher: number | undefined;
      if (mode === "normal") {
        await waitForLine("DELETING");
      } else {
        const pgrep = spawnSync("pgrep", ["-P", String(owner.pid), "-f", "read -r line"], {
          encoding: "utf8",
        });
        const pid = Number(pgrep.stdout.trim().split("\n")[0]);
        assert.ok(Number.isInteger(pid) && pid > 0, pgrep.stderr);
        pausedWatcher = pid;
        t.after(() => {
          try {
            process.kill(pid, "SIGKILL");
          } catch {
            return;
          }
        });
        process.kill(pid, "SIGSTOP");
        assert.equal(signalGroup(Number(owner.pid), "SIGKILL"), true);
        await ownerExited;
      }
      assert.equal(existsSync(join(managed, OWNER_LOCK)), true);
      const expectedError = `error: ${managed} has no live owner; action: unset ${MARKER_NAME}, AO_TEST_TMPDIR, TMPDIR, TMP and TEMP, then run again`;
      for (let i = 0; i < 6; i++) {
        const run = spawnSync(process.execPath, ["--input-type=module", "-e", lateScript], {
          env: lateEnv,
          encoding: "utf8",
        });
        assert.equal(run.stdout.includes("REUSED"), false, run.stdout);
        assert.notEqual(run.status, 0, run.stdout);
        assert.ok(run.stderr.includes(expectedError), run.stderr);
      }
      if (mode === "normal") {
        owner.stdin.end();
        const [code] = (await ownerExited) as [number | null];
        assert.equal(code, 0);
      } else if (pausedWatcher !== undefined) {
        process.kill(pausedWatcher, "SIGCONT");
      }
      while (existsSync(managed)) await delay(20);
      const remaining = readdirSync(join(root, userFolder)).filter(
        (name) => !name.startsWith(".prune.lock"),
      );
      assert.deepEqual(remaining, []);
      const syncLate = execFileSync(
        process.execPath,
        [
          "--input-type=module",
          "-e",
          `import { withScratchDir } from ${JSON.stringify(modulePath)};
           try { await withScratchDir("after-", 0, () => {}); process.exit(2); }
           catch (e) { console.log(e.message); }`,
        ],
        { env: lateEnv, encoding: "utf8" },
      );
      assert.ok(syncLate.includes(expectedError), syncLate);
      assert.equal(existsSync(managed), false);
    },
  );
}
