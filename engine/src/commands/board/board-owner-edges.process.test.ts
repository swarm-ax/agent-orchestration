import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { guardDefer } from "../../../tooling/parity/write-guard.ts";
import { runBoard } from "./entry.ts";
import {
  CURRENT_VERSION,
  fp,
  NOW,
  nudges,
  OWNED,
  plan,
  row,
  runPair,
  skillSrc,
  versions,
  WIDE_HEAD,
  wideRow,
  writeFile,
  type Spec,
} from "./owner-harness.process.test.ts";

const ENTRY_URL = new URL("./entry.ts", import.meta.url).href;
const pause = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

const edges: Spec[] = [
  {
    name: "mine quiet changelog auto-bumps version silently",
    args: ["--mine", "owner-1"],
    plans: OWNED,
    home: { "plans/.skill-versions.json": versions({ "owner-1": "1.0.0" }) },
    skill: {
      version: "1.0.1",
      changelog: "## 1.0.1\n- No orchestrator-facing changes.\n\n## 1.0.0\n- Initial.\n",
    },
    stdoutExcludes: "skill updated",
  },
  {
    name: "mine with older version prints note and acknowledge command",
    args: ["--mine", "owner-1"],
    plans: OWNED,
    home: { "plans/.skill-versions.json": versions({ "owner-1": "1.0.0" }) },
    skill: {
      version: "1.0.2",
      changelog:
        "## 1.0.2\n- Added step X.\n\n## 1.0.1\n- No orchestrator-facing changes.\n\n## 1.0.0\n- Old.\n",
    },
    stdoutIncludes: "skill updated v1.0.0→v1.0.2",
  },
  {
    name: "mine long plans-dir truncates acknowledge command",
    args: ["--mine", "owner-1", "--plans-dir", "HOME/" + "d".repeat(250)],
    plans: {},
    home: {
      ["d".repeat(250) + "/a.md"]: plan([row("a1", "pending")], "Owner thread: owner-1"),
      ["d".repeat(250) + "/.skill-versions.json"]: versions({ "owner-1": "1.0.0" }),
    },
    skill: {
      version: "1.0.1",
      changelog: "## 1.0.1\n- Added step X.\n\n## 1.0.0\n- Old.\n",
    },
    stdoutIncludes: "acknowledge: rerun board with --full to show the acknowledgement command",
  },
  {
    name: "mine empty skill-versions file defers",
    args: ["--mine", "owner-1"],
    plans: OWNED,
    home: { "plans/.skill-versions.json": "" },
    defers: "input is not plain JSON",
  },
  {
    name: "mine malformed skill-versions JSON defers",
    args: ["--mine", "owner-1"],
    plans: OWNED,
    home: { "plans/.skill-versions.json": "{bad" },
    defers: "input is not plain JSON",
  },
  {
    name: "mine non-object skill-versions refuses",
    args: ["--mine", "owner-1"],
    plans: OWNED,
    home: { "plans/.skill-versions.json": "[]" },
    expectExit: 1,
    stdoutIncludes: "invalid skill versions",
  },
  {
    name: "mine invalid stored version string refuses",
    args: ["--mine", "owner-1"],
    plans: OWNED,
    home: { "plans/.skill-versions.json": '{"owner-1": "bad"}\n' },
    expectExit: 1,
    stdoutIncludes: "repair invalid version acknowledgement 'bad' for 'owner-1'",
  },
  {
    name: "mine malformed board-nudges JSON defers",
    args: ["--mine", "owner-1"],
    plans: OWNED,
    home: {
      "plans/.skill-versions.json": versions({ "owner-1": CURRENT_VERSION }),
      "plans/.board-nudges.json": "{bad",
    },
    defers: "input is not plain JSON",
  },
  {
    name: "mine non-object owner_questions refuses",
    args: ["--mine", "owner-1"],
    plans: OWNED,
    home: {
      "plans/.skill-versions.json": versions({ "owner-1": CURRENT_VERSION }),
      "plans/.board-nudges.json": '{"days": {}, "owner_questions": []}\n',
    },
    expectExit: 1,
    stdoutIncludes: "repair invalid owner_questions value",
  },
  {
    name: "mine non-object owner_questions entry refuses",
    args: ["--mine", "owner-1"],
    plans: OWNED,
    home: {
      "plans/.skill-versions.json": versions({ "owner-1": CURRENT_VERSION }),
      "plans/.board-nudges.json": '{"days": {}, "owner_questions": {"owner-1": 1}}\n',
    },
    expectExit: 1,
    stdoutIncludes: "repair invalid owner_questions entry",
  },
  {
    name: "mine invalid delivery entry refuses",
    args: ["--mine", "owner-1"],
    plans: OWNED,
    home: {
      "plans/.skill-versions.json": versions({ "owner-1": CURRENT_VERSION }),
      "plans/.board-nudges.json":
        '{"days": {}, "owner_questions": {"owner-1": {"[\\"alpha\\", \\"a2\\"]": {"ts": "nope", "fingerprint": "bad"}}}}\n',
    },
    expectExit: 1,
    stdoutIncludes: "repair invalid delivery value",
  },
  {
    name: "mine symlink lock file defers without write",
    args: ["--mine", "owner-1"],
    plans: OWNED,
    links: { ".skill-versions.json.lock.sqlite": "missing-target" },
    defers: "owner lock is not a regular file",
  },
  {
    name: "mine FIFO lock file defers without write",
    args: ["--mine", "owner-1"],
    plans: OWNED,
    fifo: ".board-nudges.json.lock.sqlite",
    defers: "owner lock is not a regular file",
  },
  {
    name: "mine stale owned plan reports nudge offer and delivers question",
    args: ["--mine", "owner-1"],
    now: "2026-04-01T00:00:00+00:00",
    plans: OWNED,
    stdoutIncludes: "action: nudge owner-1 for alpha (stale plan);",
  },
  {
    name: "mine with empty forge cache delivers questions",
    args: ["--mine", "owner-1"],
    plans: OWNED,
    home: { ".forge-states.json": "{}" },
  },
  {
    name: "mine with --json returns the questions without delivery",
    args: ["--mine", "owner-1", "--json"],
    plans: OWNED,
    stdoutIncludes: '"needs_owner":1',
  },
  {
    name: "JSON --ack-version records version and delivered questions",
    args: ["--mine", "owner-1", "--json", "--ack-version", CURRENT_VERSION],
    plans: OWNED,
    stdoutIncludes: "bring the 1 owner decision(s) to the owner",
  },
  {
    name: "JSON --ack-version with a stale cursor records the version only",
    args: [
      "--mine",
      "owner-1",
      "--json",
      "--ack-version",
      CURRENT_VERSION,
      "--cursor",
      "p1-0000000000000000",
    ],
    plans: OWNED,
    expectExit: 1,
  },
  {
    name: "F3: stored null version acknowledgement acts as no ack",
    args: ["--mine", "owner-1"],
    plans: OWNED,
    home: { "plans/.skill-versions.json": '{"owner-1": null}\n' },
    expectExit: 0,
  },
  {
    name: "F4: invalid board-nudges still commits requested skill version ack and lock",
    args: ["--mine", "owner-1", "--ack-version", CURRENT_VERSION],
    plans: OWNED,
    home: { "plans/.board-nudges.json": '{"days": {}, "owner_questions": []}\n' },
    expectExit: 1,
    stdoutIncludes: "repair invalid owner_questions value",
  },
  {
    name: "F6: non-ASCII days error text defers without creating nudges lock",
    args: ["--mine", "owner-1"],
    plans: OWNED,
    home: {
      "plans/.skill-versions.json": versions({ "owner-1": CURRENT_VERSION }),
      "plans/.board-nudges.json": '{"days": {"x": "café"}}\n',
    },
    defers: "error text needs Python",
  },
  {
    name: "A1: integer-like days key with pending question defers before any write or lock",
    args: ["--mine", "owner-1"],
    plans: OWNED,
    home: { "plans/.board-nudges.json": '{"days": {"2026": "2026-03-03"}}\n' },
    defers: "integer-like key order needs Python",
  },
  {
    name: "A1: numeric --mine owner with pending question defers before any write or lock",
    args: ["--mine", "12345"],
    plans: { "num.md": plan([row("n1", "pending", "#1", "yes: pick")], "Owner thread: 12345") },
    defers: "integer-like key order needs Python",
  },
  {
    name: "A1-neighbour: non-finite decision cell matches Python",
    args: ["--mine", "owner-1"],
    plans: {
      "d.md": plan(
        [wideRow("d1", "running", "#1", "no", "[NaN]")],
        "Owner thread: owner-1",
        WIDE_HEAD,
      ),
    },
  },
  {
    name: "A1-neighbour: closeDue accepts a basic UTC offset",
    args: ["--mine", "owner-1"],
    plans: {
      "c.md": plan(
        ["| c1 | Item c1 | done | #1 | no | 2026-03-01T00:00:00+0000 | | | |"],
        "Owner thread: owner-1",
        WIDE_HEAD,
      ),
    },
  },
];

const realShape: Spec[] = [
  {
    name: "real-shape multi-plan owner view with custom prefixes and AO_BUILD_*",
    args: ["--mine", "t-1"],
    assets:
      "version: 1\npreferences:\n  board:\n    language: es\n    state_prefixes:\n      pending: [pending, pendiente]\n      done: [done, hecho]\nproviders: []\n",
    plans: {
      "harvest.md": plan(
        [
          wideRow("item-7", "pendiente", "#7", "no"),
          wideRow("item-8", "hecho", "#8", "no"),
          wideRow("item-9", "pendiente", "#9", "yes: ¿Regar hoy?", "", "2026-03-04T01:00:00+00:00"),
        ],
        'Owner thread: t-1\n<!-- orch:paused {"item item-7": "waiting"} -->',
        WIDE_HEAD,
      ),
      "compost.md": plan(
        [wideRow("c1", "pendiente", "acme/orchard#1", "yes: approve?")],
        "Owner thread: t-other\nRepo: acme/orchard",
        WIDE_HEAD,
      ),
    },
    home: {
      "plans/.skill-versions.json": versions({ "t-other": CURRENT_VERSION }),
      "plans/.board-nudges.json": nudges(
        {
          "t-other": {
            '["compost", "c1"]': {
              fingerprint: fp(["approve?", "pendiente"]),
              ts: "2026-03-04T02:00:00+00:00",
            },
          },
        },
        { "legacy-plan": "2026-03-01" },
      ),
    },
    env: {
      T3CODE_THREAD_ID: "t-1",
      AO_BUILD_ENGINE_VERSION: CURRENT_VERSION,
      AO_BUILD_SOURCE_TREE: "d".repeat(64),
    },
  },
  {
    name: "real-shape --ack-version with AO_PYTHON_CLI stub exiting 97",
    args: ["--mine", "t-1", "--ack-version", CURRENT_VERSION],
    plans: {
      "harvest.md": plan([row("item-9", "pending", "#9", "yes: confirm?")], "Owner thread: t-1"),
    },
    home: { "plans/.skill-versions.json": versions({ "t-1": "0.144.0" }) },
    env: {
      T3CODE_THREAD_ID: "t-1",
      AO_BUILD_ENGINE_VERSION: CURRENT_VERSION,
      AO_BUILD_SOURCE_TREE: "e".repeat(64),
    },
  },
];

void test("board owner edge and defer parity cases", async (t) => {
  for (const spec of edges) await t.test(spec.name, () => runPair(spec));
});

void test("board owner real-shape parity cases", async (t) => {
  for (const spec of realShape) await t.test(spec.name, () => runPair(spec));
});

for (const suffix of ["", "-journal", "-wal", "-shm"] as const) {
  void test(`F2: unsafe nudges lock${suffix} defers before writing skill-versions`, () => {
    const box = mkdtempSync(join(tmpdir(), "board-owner-f2-"));
    try {
      const [home, work] = [join(box, "home"), join(box, "work")];
      const pdir = join(home, "plans");
      mkdirSync(pdir, { recursive: true });
      mkdirSync(work, { recursive: true });
      writeFile(join(home, "assets.yaml"), "providers: []\n");
      writeFile(join(pdir, "alpha.md"), OWNED["alpha.md"]);
      const nudgesLock = join(pdir, ".board-nudges.json.lock.sqlite" + suffix);
      writeFileSync(nudgesLock, "");
      chmodSync(nudgesLock, 0o644);
      const out = guardDefer(["board", "--mine", "owner-1", "--now", NOW], () =>
        runBoard(["--mine", "owner-1", "--now", NOW], {
          cwd: work,
          assetsPath: join(home, "assets.yaml"),
          home,
          env: { PATH: process.env.PATH ?? "", HOME: home, LANG: "C.UTF-8" },
        }),
      );
      assert.equal(out.status, "defer", JSON.stringify(out));
      assert.equal(out.reason, "owner lock is unsafe");
      assert.equal(existsSync(join(pdir, ".skill-versions.json")), false);
    } finally {
      rmSync(box, { recursive: true, force: true });
    }
  });
}

void test("board owner waits for a concurrent SQLite lock and merges both owners", async () => {
  const box = mkdtempSync(join(tmpdir(), "board-owner-lock-"));
  const lockDbUrl = new URL("../shared/lock-db.ts", import.meta.url).href;
  let holder: ChildProcess | undefined;
  let child: ChildProcess | undefined;
  try {
    const [home, work] = [join(box, "home"), join(box, "work")];
    const pdir = join(home, "plans");
    mkdirSync(pdir, { recursive: true });
    mkdirSync(work, { recursive: true });
    const skillCopy = join(box, "skill");
    cpSync(skillSrc, skillCopy, { recursive: true });
    writeFileSync(join(skillCopy, "scripts/orch.py"), "import sys\nsys.exit(97)\n");
    writeFile(join(home, "assets.yaml"), "providers: []\n");
    writeFile(join(pdir, "alpha.md"), OWNED["alpha.md"]);
    const state = join(pdir, ".skill-versions.json");
    const initial = versions({ "owner-0": CURRENT_VERSION });
    writeFileSync(state, initial);
    const holderScript = [
      `import { readFileSync, writeFileSync } from "node:fs";`,
      `import { holdLockDb } from ${JSON.stringify(lockDbUrl)};`,
      `const [s, l, v] = process.argv.slice(1);`,
      `const held = holdLockDb(l);`,
      `try {`,
      `  const before = readFileSync(s);`,
      `  process.stdout.write("locked\\n");`,
      `  await new Promise((r) => { process.stdin.resume(); process.stdin.once("end", r); });`,
      `  const after = readFileSync(s);`,
      `  if (!after.equals(before)) throw new Error("state changed under lock: " + after.toString());`,
      `  const d = JSON.parse(after.toString("utf8")); d["owner-other"] = v;`,
      `  writeFileSync(s, JSON.stringify(d) + "\\n");`,
      `} finally { held.release(); }`,
    ].join("\n");
    holder = spawn(
      process.execPath,
      ["--input-type=module", "-e", holderScript, state, state + ".lock.sqlite", CURRENT_VERSION],
      { stdio: ["pipe", "pipe", "pipe"] },
    );
    const h = holder;
    let holderErr = "";
    h.stderr?.on("data", (c: Buffer) => {
      holderErr += c.toString("utf8");
    });
    const holderExit = new Promise<number | null>((r) => h.once("exit", r));
    await new Promise<void>((resolveReady, rejectReady) => {
      let buf = "";
      h.stdout?.on("data", (c: Buffer) => {
        if ((buf += c.toString("utf8")).includes("locked")) resolveReady();
      });
      h.once("error", rejectReady);
      h.once("exit", (code) => {
        if (!buf.includes("locked")) rejectReady(new Error(`holder exited early: ${code}`));
      });
    });
    const env = {
      cwd: work,
      assetsPath: join(home, "assets.yaml"),
      home,
      env: {
        PATH: process.env.PATH ?? "",
        HOME: home,
        LANG: "C.UTF-8",
        AO_PYTHON_CLI: join(skillCopy, "scripts/orch.py"),
      },
    };
    const runner = `import { runBoard } from ${JSON.stringify(ENTRY_URL)};
process.stdout.write("ready\\n");
const res = runBoard(${JSON.stringify(["--mine", "owner-1", "--ack-version", CURRENT_VERSION, "--now", NOW])}, ${JSON.stringify(env)});
process.stdout.write("RESULT:" + JSON.stringify(res) + "\\n");`;
    child = spawn(process.execPath, ["--input-type=module", "-e", runner], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    const c = child;
    let [out, err, exited] = ["", "", false];
    c.stderr?.on("data", (d: Buffer) => {
      err += d.toString("utf8");
    });
    const childExit = new Promise<number | null>((r) =>
      c.once("exit", (code) => {
        exited = true;
        r(code);
      }),
    );
    await new Promise<void>((resolveReady, rejectReady) => {
      c.stdout?.on("data", (d: Buffer) => {
        out += d.toString("utf8");
        if (out.includes("ready\n")) resolveReady();
      });
      c.once("error", rejectReady);
      c.once("exit", (code) => {
        if (!out.includes("ready\n")) rejectReady(new Error(`child exited early: ${code}: ${err}`));
      });
    });
    // Hold the lock until the engine has reached casWrite and is proven not to have written.
    let sawWait = false;
    for (let i = 0; i < 150; i++) {
      assert.equal(exited, false, `engine exited while SQLite lock was held: ${out} ${err}`);
      assert.equal(readFileSync(state, "utf8"), initial, "engine wrote while SQLite lock was held");
      if (readdirSync(pdir).some((f) => f.startsWith(".orch-"))) {
        sawWait = true;
        break;
      }
      await pause(20);
    }
    assert.ok(sawWait, "engine never entered casWrite wait while SQLite lock was held");
    await pause(120);
    assert.equal(exited, false, `engine finished before SQLite lock release: ${out}`);
    assert.equal(readFileSync(state, "utf8"), initial, "engine wrote before SQLite lock release");
    h.stdin?.end();
    assert.equal(await holderExit, 0, holderErr);
    assert.equal(await childExit, 0, err);
    const line = out.split("\n").find((l) => l.startsWith("RESULT:"));
    assert.ok(line !== undefined, `missing RESULT: ${out}`);
    const res = JSON.parse(line.slice("RESULT:".length)) as {
      status: string;
      exitCode?: number;
      stderr?: string;
    };
    assert.equal(res.status, "handled", JSON.stringify(res));
    assert.equal(res.exitCode, 0, res.stderr);
    assert.deepEqual(JSON.parse(readFileSync(state, "utf8")), {
      "owner-0": CURRENT_VERSION,
      "owner-1": CURRENT_VERSION,
      "owner-other": CURRENT_VERSION,
    });
  } finally {
    if (holder && holder.exitCode === null) holder.kill("SIGKILL");
    if (child && child.exitCode === null) child.kill("SIGKILL");
    rmSync(box, { recursive: true, force: true });
  }
});
