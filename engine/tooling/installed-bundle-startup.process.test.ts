// Bundled daemon: what it loaded must be what it keeps watching, and each watched folder and
// directory check closes the daemon on its own (#3797 review, round 1).
import assert from "node:assert/strict";
import {
  appendFileSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import test from "node:test";

import {
  bootDaemon,
  healthReq,
  rotate,
  sendRaw,
  sleep,
  stopQuietly,
} from "./installed-bundle-daemon.fixture.ts";
import { install, versionedBundle } from "./installed-bundle.fixture.ts";

const q = (value: string) => JSON.stringify(value);

await test("bundled daemon startup and idle freshness", { timeout: 300_000 }, async (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "ao-ibs-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const previous = process.umask(0o077);
  t.after(() => process.umask(previous));
  const { env } = await install(root);
  const config = join(env.HOME ?? "", ".config", "agent-orchestration");
  mkdirSync(config, { recursive: true });
  writeFileSync(join(config, "assets.yaml"), "preferences:\n  daemon:\n    mode: on\n");
  const socket = join(env.XDG_RUNTIME_DIR ?? "", "ao", "d.sock");
  // `daemon()` looks for this leftover after every import and before the capture.
  const discovery = join(env.XDG_RUNTIME_DIR ?? "", "ao", "orchd.runtime.json.tmp");
  const bundle = await versionedBundle("a".repeat(40));
  const skill = readFileSync(join(root, "skill", "SKILL.md"), "utf8");
  const otherVersion = skill.replace(/version: "\d/u, (match) => match.slice(0, -1) + "9");
  const otherBuild = bundle.replaceAll("a".repeat(40), "b".repeat(40));
  assert.notEqual(otherVersion, skill);
  assert.notEqual(otherBuild, bundle);
  assert.equal(otherBuild.length, bundle.length);

  const past = 1_700_000_000;
  const old = (file: string, text: string) => {
    writeFileSync(file, text);
    utimesSync(file, past, past);
  };
  // Every link and its target live in different folders, so one folder sees each change.
  function layout(name: string) {
    const dir = join(root, name);
    const at = (...parts: string[]) => join(dir, ...parts);
    for (const sub of ["bin", "bin-target", "skill/scripts", "skill-target"])
      mkdirSync(at(sub), { recursive: true });
    old(at("bin-target", "entry.mjs"), bundle);
    old(at("skill-target", "SKILL.md"), skill);
    symlinkSync("../bin-target/entry.mjs", at("bin", "entry.mjs"));
    symlinkSync("../skill-target/SKILL.md", at("skill", "SKILL.md"));
    return { at, entry: at("bin", "entry.mjs"), env: { ...env, AO_SKILL_DIR: at("skill") } };
  }
  const start = (entry: string, childEnv: NodeJS.ProcessEnv, hook = "", listening = true) => {
    const file = join(root, "hook.cjs");
    writeFileSync(
      file,
      `const fs = require("node:fs"); delete process.env.NODE_OPTIONS;\n${hook}\n`,
    );
    return bootDaemon(
      process.execPath,
      [entry, "daemon", "--foreground"],
      { ...childEnv, NODE_OPTIONS: `--require=${file}` },
      listening,
    );
  };
  async function closes(daemon: Awaited<ReturnType<typeof start>>, code = 0) {
    try {
      // On the time limit the process still runs, and the assertion says so.
      await daemon.closed.catch(() => undefined);
      assert.equal(daemon.child.exitCode, code, daemon.errors());
    } finally {
      await stopQuietly(daemon.child);
    }
  }
  async function refuses(daemon: Awaited<ReturnType<typeof start>>) {
    const reply = await sendRaw(socket, healthReq());
    if (reply !== "") await stopQuietly(daemon.child);
    assert.equal(reply, "");
    await closes(daemon);
  }
  async function neverListens(
    daemon: Awaited<ReturnType<typeof start>>,
    message: string,
    code = 0,
  ) {
    await closes(daemon, code);
    assert.equal(daemon.output().includes("listening "), false, daemon.output());
    assert.ok(daemon.errors().includes(message), daemon.errors());
  }
  // Runs `swap` before (or after) call number `nth` of an fs function on `file`.
  const onCall = (name: string, file: string, nth: number, swap: string, after = false) => `
{ const orig = fs.${name}; let seen = 0;
fs.${name} = function (file, ...rest) {
  const hit = String(file) === ${q(file)} && ++seen === ${nth};
  if (hit && ${!after}) { ${swap} }
  const result = orig.call(this, file, ...rest);
  if (hit && ${after}) { ${swap} }
  return result;
}; }`;
  const over = (from: string, to: string) => `fs.renameSync(${q(from)}, ${q(to)});`;

  await t.test("another build renamed over the loaded .mjs never listens", async () => {
    const { at, entry, env: childEnv } = layout("r2");
    old(at("next.mjs"), otherBuild);
    const swap = over(at("next.mjs"), at("bin-target", "entry.mjs"));
    const daemon = await start(entry, childEnv, onCall("realpathSync", entry, 2, swap), false);
    await neverListens(daemon, "Source changed at " + q(entry));
  });

  await t.test("a skill replaced right after its version was read never listens", async () => {
    const { at, entry, env: childEnv } = layout("r3");
    old(at("next.md"), otherVersion);
    const file = at("skill", "SKILL.md");
    const swap = over(at("next.md"), at("skill-target", "SKILL.md"));
    const daemon = await start(entry, childEnv, onCall("readFileSync", file, 1, swap, true), false);
    await neverListens(daemon, "Source changed at " + q(file));
  });

  // The bundle carries the version of SKILL.md, so its fallback equals what was read.
  for (const source of ["AO_SKILL_DIR", "AO_PYTHON_CLI"] as const)
    for (const change of ["deleted", "unversioned", "deleted before capture", "folder deleted"])
      await t.test(`a skill ${change} while loading (${source}) never listens`, async () => {
        const { at, entry } = layout(`lost-${source}-${change.replaceAll(" ", "-")}`);
        const cli = at("skill", "scripts", "orch.py");
        writeFileSync(cli, "");
        old(at("next.md"), skill.replace(/version: "/u, 'release: "'));
        const file = at("skill", "SKILL.md");
        const swap = {
          deleted: `fs.rmSync(${q(file)});`,
          unversioned: over(at("next.md"), file),
          "deleted before capture": `fs.rmSync(${q(file)});`,
          "folder deleted": `fs.rmSync(${q(at("skill"))}, { recursive: true });`,
        }[change];
        assert.ok(swap !== undefined);
        const hook =
          change === "deleted before capture"
            ? onCall("lstatSync", discovery, 1, swap)
            : onCall("readFileSync", file, 1, swap, true);
        const childEnv = { ...env, [source]: source === "AO_SKILL_DIR" ? at("skill") : cli };
        await neverListens(await start(entry, childEnv, hook, false), "Source changed at ");
      });

  await t.test("a skill folder rotated to an equal version never listens", async () => {
    const { at, entry, env: childEnv } = layout("r3-folder");
    // Both folders share every file, so only the folder itself tells them apart.
    renameSync(at("skill", "scripts"), at("scripts"));
    symlinkSync("../scripts", at("skill", "scripts"));
    cpSync(at("skill"), at("skill-z"), { recursive: true, verbatimSymlinks: true });
    symlinkSync("skill", at("cur"));
    symlinkSync("skill-z", at("cur.next"));
    const file = at("cur", "SKILL.md");
    const daemon = await start(
      entry,
      { ...childEnv, AO_SKILL_DIR: at("cur") },
      onCall("readFileSync", file, 1, over(at("cur.next"), at("cur")), true),
      false,
    );
    await neverListens(daemon, "Source changed at " + q(file));
  });

  await t.test("an entry that becomes a link cycle while loading exits 1", async () => {
    const { at, entry, env: childEnv } = layout("eloop");
    symlinkSync("entry.mjs", at("cycle"));
    const swap = over(at("cycle"), entry);
    const daemon = await start(entry, childEnv, onCall("realpathSync", entry, 2, swap), false);
    await neverListens(daemon, "Symlink cycle at " + q(entry), 1);
  });

  await t.test("a file as new as the process start never listens", async () => {
    const { at, entry, env: childEnv } = layout("threshold");
    utimesSync(at("skill-target", "SKILL.md"), past - 1000, past - 1000);
    const hook = `Object.defineProperty(performance, "timeOrigin", { value: ${past * 1000} });`;
    await neverListens(await start(entry, childEnv, hook, false), "Source changed at " + q(entry));
  });

  // No request is sent: only the watch on the named folder can close these.
  for (const [folder, name] of [
    ["bin-target", "entry.mjs"],
    ["skill-target", "SKILL.md"],
    ["bin", "entry.mjs"],
    ["skill", "SKILL.md"],
  ] as const)
    await t.test(`an idle daemon closes on a change in ${folder}`, async () => {
      const { at, entry, env: childEnv } = layout("idle-" + folder);
      const daemon = await start(entry, childEnv);
      const file = at(folder, name);
      if (folder.endsWith("-target")) appendFileSync(file, "\n");
      else {
        old(at("elsewhere"), readFileSync(file, "utf8"));
        rotate(file, at("elsewhere"));
      }
      await closes(daemon);
      assert.ok(daemon.errors().includes("Source changed at "), daemon.errors());
    });

  await t.test("an asynchronous watch error closes with its path and action", async () => {
    const { at, entry, env: childEnv } = layout("async");
    const hook = `const orig = fs.watch;
fs.watch = function (file, ...rest) {
  const watcher = orig.call(this, file, ...rest);
  if (String(file) === ${q(at("skill"))})
    process.on("SIGUSR2", () => watcher.emit("error", new Error("injected")));
  return watcher;
};`;
    const daemon = await start(entry, childEnv, hook);
    daemon.child.kill("SIGUSR2");
    await closes(daemon);
    assert.ok(daemon.errors().includes(q(at("skill")) + ": "), daemon.errors());
    assert.ok(daemon.errors().includes("injected"), daemon.errors());
    assert.ok(daemon.errors().includes("action: "), daemon.errors());
  });

  for (const replaced of ["skill", "skill/scripts"])
    await t.test(`replacing the directory ${replaced} closes the daemon`, async () => {
      const { at, entry, env: childEnv } = layout("dir-" + replaced.replace("/", "-"));
      const daemon = await start(entry, childEnv);
      // Stopped, so the daemon sees the final state and not the missing directory.
      daemon.child.kill("SIGSTOP");
      renameSync(at(replaced), at("previous"));
      mkdirSync(at(replaced));
      for (const name of readdirSync(at("previous")))
        renameSync(at("previous", name), at(replaced, name));
      daemon.child.kill("SIGCONT");
      await refuses(daemon);
    });

  await t.test("a SKILL.md that appears later closes before the next reply", async () => {
    const { at, entry } = layout("r7");
    mkdirSync(at("bare", "scripts"), { recursive: true });
    writeFileSync(at("bare", "scripts", "orch.py"), "");
    const daemon = await start(entry, { ...env, AO_PYTHON_CLI: at("bare", "scripts", "orch.py") });
    old(at("bare", "SKILL.md"), skill);
    await refuses(daemon);
  });

  await t.test("with a Python worker, edits while it loads close and chmod does not", async () => {
    const { at, entry, env: childEnv } = layout("r1");
    cpSync(join(root, "skill", "scripts"), at("skill", "scripts"), { recursive: true });
    const script = at("skill", "scripts", "orch.py");
    const python = { ...childEnv, AO_DAEMON_BACKEND: "python" };
    const whenSpawned = (action: string) => `
const cp = require("node:child_process"); const orig = cp.spawn;
cp.spawn = function (...args) { const child = orig.apply(this, args); ${action} return child; };`;
    const kept = await start(entry, python, whenSpawned(`fs.chmodSync(${q(script)}, 0o640);`));
    try {
      await sleep(300);
      assert.equal(kept.child.exitCode, null, kept.errors());
      assert.equal(kept.errors(), "");
    } finally {
      await stopQuietly(kept.child);
    }
    const edit = `fs.appendFileSync(${q(script)}, "\\n"); fs.utimesSync(${q(script)}, 1, 1);`;
    const edited = await start(entry, python, whenSpawned(edit), false);
    await closes(edited);
    assert.ok(edited.errors().includes("Source changed at " + q(script)), edited.errors());
  });
});
