import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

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
    links: { ".skill-versions.json.lock": "missing-target" },
    defers: "owner lock is not a regular file",
  },
  {
    name: "mine FIFO lock file defers without write",
    args: ["--mine", "owner-1"],
    plans: OWNED,
    fifo: ".board-nudges.json.lock",
    defers: "owner lock is not a regular file",
  },
  {
    name: "mine stale owned plan defers before any write",
    args: ["--mine", "owner-1"],
    now: "2026-04-01T00:00:00+00:00",
    plans: OWNED,
    defers: "nudge offers need Python",
  },
  {
    name: "mine with forge cache defers before any write",
    args: ["--mine", "owner-1"],
    plans: OWNED,
    home: { ".forge-states.json": "{}" },
    defers: "forge cache needs Python",
  },
  {
    name: "mine with --json defers before any write",
    args: ["--mine", "owner-1", "--json"],
    plans: OWNED,
    defers: "flag needs argparse",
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
    name: "A1-neighbour: non-finite decision cell defers before any write or lock",
    args: ["--mine", "owner-1"],
    plans: {
      "d.md": plan(
        [wideRow("d1", "running", "#1", "no", "[NaN]")],
        "Owner thread: owner-1",
        WIDE_HEAD,
      ),
    },
    defers: "decision cell needs Python",
  },
  {
    name: "A1-neighbour: unusual closeDue Updated timestamp defers before any write or lock",
    args: ["--mine", "owner-1"],
    plans: {
      "c.md": plan(
        ["| c1 | Item c1 | done | #1 | no | 2026-03-01T00:00:00+0000 | | | |"],
        "Owner thread: owner-1",
        WIDE_HEAD,
      ),
    },
    defers: "timestamp form needs Python",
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

void test("board owner waits for a concurrent Python flock and merges both owners", async () => {
  const box = mkdtempSync(join(tmpdir(), "board-owner-lock-"));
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
    writeFileSync(state, versions({ "owner-0": CURRENT_VERSION }));
    const holder = spawn(
      "python3",
      [
        "-c",
        "import fcntl,json,sys,time\ns,l,v=sys.argv[1:4]\nwith open(l,'a+b') as fh:\n fcntl.flock(fh.fileno(),fcntl.LOCK_EX)\n print('locked',flush=True)\n time.sleep(0.25)\n d=json.load(open(s)); d['owner-py']=v\n json.dump(d,open(s,'w'),sort_keys=True); open(s,'a').write('\\n')",
        state,
        state + ".lock",
        CURRENT_VERSION,
      ],
      { stdio: ["ignore", "pipe", "pipe"] },
    );
    await new Promise<void>((resolveReady, rejectReady) => {
      let buf = "";
      holder.stdout.on("data", (c: Buffer) => {
        if ((buf += c.toString("utf8")).includes("locked")) resolveReady();
      });
      holder.once("error", rejectReady);
      holder.once("exit", (code) => {
        if (!buf.includes("locked")) rejectReady(new Error(`holder exited early: ${code}`));
      });
    });
    const res = runBoard(["--mine", "owner-1", "--ack-version", CURRENT_VERSION, "--now", NOW], {
      cwd: work,
      assetsPath: join(home, "assets.yaml"),
      home,
      env: {
        PATH: process.env.PATH ?? "",
        HOME: home,
        LANG: "C.UTF-8",
        AO_PYTHON_CLI: join(skillCopy, "scripts/orch.py"),
      },
    });
    assert.equal(await new Promise<number | null>((r) => holder.once("exit", r)), 0);
    assert.equal(res.status, "handled", JSON.stringify(res));
    assert.equal(res.exitCode, 0, res.stderr);
    assert.deepEqual(JSON.parse(readFileSync(state, "utf8")), {
      "owner-0": CURRENT_VERSION,
      "owner-1": CURRENT_VERSION,
      "owner-py": CURRENT_VERSION,
    });
  } finally {
    rmSync(box, { recursive: true, force: true });
  }
});
