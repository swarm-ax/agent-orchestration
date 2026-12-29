import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  mkdirSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { runFollowups } from "./entry.ts";

const ORCH = new URL("../../../../skills/agent-orchestration/scripts/orch.py", import.meta.url)
  .pathname;
const NOW = "2026-12-25T10:20:30+00:00";
const archive = "followups-archive.jsonl";
const provider = "providers:\n  - id: codex\n    status: ok\n";
const recorded = "    recorded_at: 2026-12-24T00:00:00+00:00\n";
const heading = "version: 1\n" + provider + "followups:\n";
const active = "  - kind: resume\n    ref: pending-ref\n    needs: any\n";
const old = active.replace("pending-ref", "old-ref") + recorded.replace("-24T", "-01T");
const catalog = "models:\n  - id: gpt-5.4\n    family: openai\n    rating: rated\n";
const archived =
  JSON.stringify({
    archived_at: "2026-12-10T00:00:00+00:00",
    followup: { kind: "resume", ref: "old-ref", needs: "any", seen_at: NOW },
  }) + "\n";

function seed(t: TestContext, assets?: string, archiveBody?: string): string {
  const home = mkdtempSync(join(tmpdir(), "followups-read-"));
  t.after(() => {
    chmodSync(home, 0o700);
    rmSync(home, { recursive: true, force: true });
  });
  writeFileSync(join(home, "catalog.yaml"), catalog);
  if (assets !== undefined) writeFileSync(join(home, "assets.yaml"), assets);
  if (archiveBody !== undefined) writeFileSync(join(home, archive), archiveBody);
  return home;
}
const args = (home: string, mode: readonly string[]) => [
  "followups",
  "--now",
  NOW,
  "--assets",
  join(home, "assets.yaml"),
  "--catalog",
  join(home, "catalog.yaml"),
  ...mode,
];
const bytes = (home: string, name: string) => {
  const path = join(home, name);
  return existsSync(path) ? readFileSync(path) : undefined;
};
function compare(
  t: TestContext,
  mode: readonly string[],
  assets?: string,
  archiveBody?: string,
  setup?: (home: string) => void,
  harness?: string,
) {
  const py = seed(t, assets, archiveBody);
  const en = seed(t, assets, archiveBody);
  setup?.(py);
  setup?.(en);
  const oracle = spawnSync("python3", ["-I", "-B", ORCH, ...args(py, mode)], {
    cwd: py,
    encoding: "utf8",
    env: {
      PATH: process.env.PATH,
      HOME: py,
      TMPDIR: py,
      AGENT_ORCHESTRATION_ENGINE: "python",
      AO_ENGINE: "python",
      AGENT_ORCHESTRATION_HARNESS: harness,
    },
  });
  assert.ifError(oracle.error);
  const result = runFollowups(args(en, mode), {
    home: en,
    cwd: en,
    env: { HOME: en, AGENT_ORCHESTRATION_HARNESS: harness },
  });
  assert.deepEqual(result, {
    status: "handled",
    exitCode: oracle.status,
    stdout: oracle.stdout.replaceAll(py, en),
    stderr: oracle.stderr.replaceAll(py, en),
  });
  for (const name of ["assets.yaml", archive]) assert.deepEqual(bytes(en, name), bytes(py, name));
  return oracle.stdout;
}

const modes = [
  { name: "empty listing", flags: [] },
  { name: "default listing observes an undated entry", flags: [], assets: heading + active + old },
  {
    name: "due without offers uses asset readiness",
    flags: ["--due"],
    assets: heading + active + recorded,
  },
  {
    name: "due groups available offers",
    flags: ["--due", "--available", "codex:gpt-5.4"],
    assets: heading + active + recorded,
  },
  {
    name: "full due lists offers separately",
    flags: ["--due", "--full", "--available", "codex:gpt-5.4"],
    assets: heading + active + recorded,
  },
  {
    name: "available but exhausted stays pending",
    flags: ["--available", "codex:gpt-5.4"],
    assets: (heading + active + recorded).replace("status: ok", "status: exhausted"),
  },
  {
    name: "future resume stays pending until quota recovery",
    flags: ["--available", "codex:gpt-5.4"],
    assets: heading + active + recorded + "    after: 2026-12-26T12:00:00+00:00\n",
  },
  {
    name: "on-recovery resume can be due before after",
    flags: ["--due", "--available", "codex:gpt-5.4"],
    assets:
      heading + active + recorded + "    after: 2026-12-26T12:00:00+00:00\n    on_recovery: true\n",
  },
  {
    name: "stale listing caps after ten entries",
    flags: ["--stale"],
    assets:
      heading + Array.from({ length: 12 }, (_, i) => old.replace("old-ref", `old-${i}`)).join(""),
  },
  {
    name: "full expiry archives every stale entry",
    flags: ["--expire", "--full"],
    assets:
      heading + Array.from({ length: 12 }, (_, i) => old.replace("old-ref", `old-${i}`)).join(""),
  },
  { name: "explicit empty offers", flags: ["--available="], assets: heading + active + recorded },
  {
    name: "ref and kind are add operands",
    flags: ["--ref", "other", "--kind", "ui-review"],
    assets: heading + active + recorded,
  },
  {
    name: "stale observes without archiving",
    flags: ["--stale"],
    assets: heading + active + old,
    archiveBody: archived,
  },
  {
    name: "restore into existing assets",
    flags: ["--restore", "old-ref"],
    assets: heading + active,
    archiveBody: archived,
  },
  { name: "restore into absent assets", flags: ["--restore", "old-ref"], archiveBody: archived },
  {
    name: "restore skips a matching active key",
    flags: ["--restore", "old-ref"],
    assets: heading + old,
    archiveBody: archived,
  },
  { name: "unrecognized archive alias", flags: ["--archive"] },
  { name: "unrecognized all alias", flags: ["--all"] },
  { name: "unrecognized provider filter", flags: ["--provider", "codex"] },
];

await test("numeric need matches a numeric catalog strength", (t) => {
  const out = compare(
    t,
    ["--due", "--available", "codex:gpt-5.4"],
    heading + active.replace("needs: any", "needs: 123") + recorded,
    undefined,
    (home) => writeFileSync(join(home, "catalog.yaml"), catalog + "    strengths: [123]\n"),
  );
  assert.ok(out.startsWith("followup due: [resume] via codex: pending-ref\n"), out);
});

for (const { name, flags, assets, archiveBody } of modes) {
  await test(`followups ${name} matches Python`, (t) => {
    compare(t, flags, assets, archiveBody);
  });
}

await test("followups read defers unsupported bytes before locking or staging", (t) => {
  for (const assets of [
    `\ufeff${heading}${active}`,
    (heading + active).replaceAll("\n", "\r\n"),
    "version: 1\nfollowups: [{kind: resume, ref: pending-ref}]\n",
    heading + active + "    extra: 9007199254740993\n",
    heading + active + "preferences:\n  large_count: 9007199254740993\n",
  ]) {
    const home = seed(t, assets, archived);
    const names = readdirSync(home);
    const result = runFollowups(args(home, ["--due"]), {
      home,
      env: { HOME: home },
      ops: {
        mkdirp: () => assert.fail("acquired a lock"),
        writeStaged: () => assert.fail("staged a write"),
      },
    });
    assert.equal(result.status, "defer", JSON.stringify(result));
    assert.deepEqual(readdirSync(home), names);
    assert.equal(bytes(home, "assets.yaml")?.toString(), assets);
    assert.equal(bytes(home, archive)?.toString(), archived);
  }
});

const overlay = "harnesses:\n  codex:\n    preferences:\n      tier_floors:\n        T1: 99\n";
const duplicateGroups =
  "    groups:\n      - name: first\n        window: 5h\n        models: [gpt-5.4]\n      - name: second\n        window: 5h\n        models: [gpt-5.4]\n";
function paused(home: string) {
  mkdirSync(join(home, "plans"));
  for (const slug of ["a-plan", "z-plan"])
    writeFileSync(
      join(home, "plans", slug + ".md"),
      '# Plan\n\n## Current state\n<!-- orch:paused {"plan": "waiting"} -->\n',
    );
}
await test("R1 F3: hold actions follow followup order", (t) => {
  const entries = ["z-plan", "a-plan"].map(
    (slug) => active.replace("pending-ref", slug) + recorded,
  );
  compare(t, [], heading + entries.join(""), undefined, paused);
});
await test("R1 F5: listing still shows entries when observation cannot be saved", (t) => {
  compare(t, [], heading + active, undefined, (home) => {
    chmodSync(home, 0o500);
  });
});

for (const key of ["assets", "catalog", "ledger"]) {
  await test(`R1 F2 empty ${key} matches Python before observing undated entries`, (t) => {
    compare(t, [`--${key}=`], heading + active);
  });
}

await test("R1 F7 ambiguous alias leaves fallback to Python before writing", (t) => {
  const assets =
    heading.replace(provider, provider + "    aliases: [alternate]\n  - id: alternate\n") + active;
  const py = seed(t, assets);
  const en = seed(t, assets);
  const env = { AGENT_ORCHESTRATION_HARNESS: "codex" };
  const oracle = spawnSync("python3", ["-I", "-B", ORCH, ...args(py, [])], {
    encoding: "utf8",
    env: { ...env, PATH: process.env.PATH, HOME: py, AGENT_ORCHESTRATION_ENGINE: "python" },
  });
  assert.equal(oracle.status, 1, oracle.stdout + oracle.stderr);
  const before = readdirSync(en);
  const result = runFollowups(args(en, []), { home: en, env: { ...env, HOME: en } });
  assert.deepEqual(result, { status: "defer", reason: "ambiguous provider alias" });
  assert.deepEqual(readdirSync(en), before);
  assert.equal(bytes(en, "assets.yaml")?.toString(), assets);
});

await test("harness tier floors override shared preferences for listing", (t) => {
  const assets = heading + active.replace("needs: any", "needs: T1") + overlay;
  const setup = (home: string) =>
    writeFileSync(join(home, "catalog.yaml"), catalog + "    scores: {high: 30}\n");
  const mode = ["--available", "codex:gpt-5.4"];
  assert.ok(compare(t, mode, assets, undefined, setup, "codex").startsWith("no followups"));
  assert.ok(compare(t, mode, assets, undefined, setup, "t3").startsWith("followup due:"));
});

await test("overlapping partitions use their own quota and locks for inventory", (t) => {
  const variants = [
    duplicateGroups,
    duplicateGroups.replace("name: first", "name: first\n        status: exhausted"),
    duplicateGroups.replace("name: second", "name: second\n        policy: avoid"),
    "    groups:\n      - name: locks\n        models: [gpt-5.4]\n        exhausted_models: {gpt-5.4: 2027-01-01T00:00:00+00:00}\n      - name: quota\n        window: 5h\n        models: [gpt-5.4]\n",
    duplicateGroups.replace("models: [gpt-5.4]", "models: [alias-54]"),
  ];
  for (const groups of variants) {
    const assets = heading.replace(provider, provider + groups) + active;
    const setup = (home: string) =>
      writeFileSync(join(home, "catalog.yaml"), catalog + "    aliases: [alias-54]\n");
    compare(t, ["--due"], assets, undefined, setup);
    compare(t, ["--available", "codex:gpt-5.4"], assets, undefined, setup);
  }
});

await test("emergency approval eligibility matches Python in discovery and inventory", (t) => {
  const common = heading.replace(provider, provider + "    used_percent: 40\n") + active + recorded;
  const setup = (home: string) =>
    writeFileSync(join(home, "catalog.yaml"), catalog + "    cost: emergency\n");
  for (const approval of [
    "gpt-5.4",
    '"codex:*"',
    "invalid",
    "{target: gpt-5.4, until: 2026-12-26T00:00+00:00}",
    "{target: gpt-5.4, until: 2026-12-24T00:00:00+00:00}",
    "{target: gpt-5.4, when: {min_headroom: 60}}",
    "{target: gpt-5.4, when: {min_headroom: 61}}",
    "{target: gpt-5.4, when: {role: [reviewer]}}",
    "{target: gpt-5.4, until: next-reset}",
    "{target: gpt-5.4, until: next-reset, bound: [{scope: \"('codex', None, '')\", used_percent: 30}]}",
    "target: gpt-5.4\n      until: next-reset\n      bound:\n        - scope: ('codex', None, '')\n          used_percent: 30\n        - scope: ('codex', None, '\\x61')\n          used_percent: 30",
    "{target: gpt-5.4, until: next-reset, bound: [{scope: \"('codex', None, '')\", used_percent: 30}], backstop: 2026-12-24T00:00:00+00:00}",
  ]) {
    const assets = common + `preferences:\n  approved_emergency:\n    - ${approval}\n`;
    compare(t, ["--due"], assets, undefined, setup);
    compare(t, ["--available", "codex:gpt-5.4"], assets, undefined, setup);
  }
});

await test("an effort grant unlocks only that effort and preserves pool effort restrictions", (t) => {
  const setup = (home: string) =>
    writeFileSync(join(home, "catalog.yaml"), catalog + "    scores: {high: 10, max: 80}\n");
  const flags = ["--available", "codex:gpt-5.4"];
  const base = heading + active.replace("needs: any", "needs: T1") + recorded;
  const grant = "preferences:\n  approved_emergency: [gpt-5.4@max]\n";
  assert.ok(compare(t, flags, base, undefined, setup).startsWith("no followups"));
  assert.ok(compare(t, flags, base + grant, undefined, setup).startsWith("followup due:"));
  const restricted = base.replace(provider, provider + "    efforts: [high]\n");
  assert.ok(compare(t, flags, restricted + grant, undefined, setup).startsWith("no followups"));
});

function pauseTable(home: string, record: string) {
  mkdirSync(join(home, "plans"));
  writeFileSync(
    join(home, "plans", "p.md"),
    [
      "## Current state",
      `<!-- orch:paused ${record} -->`,
      "| ID | Item | State | Needs owner | Ref |",
      "| --- | --- | --- | --- | --- |",
      "| first | First | pending | no | - |",
      "| second | Second | pending | no | - |",
      "| third | Third | pending | no | |",
      "",
    ].join("\n"),
  );
}
for (const [name, ref, record] of [
  ["trims refs", "' second '", '{"item second": "waiting"}'],
  ["checks later matching rows", "-", '{"item second": "waiting"}'],
  ["ignores empty refs", "''", '{"plan": "waiting"}'],
] as const) {
  await test(`R2 F2: ${name}`, (t) => {
    compare(t, [], heading + active.replace("pending-ref", ref) + recorded, undefined, (home) =>
      pauseTable(home, record),
    );
  });
}

for (const scan of ["directory", "file"]) {
  await test(`R2 F3: unreadable plan ${scan} defers with a specific reason`, (t) => {
    const home = seed(t, heading + active);
    const plans = join(home, "plans");
    if (scan === "directory") writeFileSync(plans, "");
    else mkdirSync(join(plans, "p.md"), { recursive: true });
    assert.deepEqual(runFollowups(args(home, []), { home }), {
      status: "defer",
      reason: "unreadable pause state needs Python",
    });
    assert.equal(bytes(home, "assets.yaml")?.toString(), heading + active);
  });
}

function writePausedPlan(home: string, name: string, table = "") {
  const folder = join(home, "plans");
  mkdirSync(folder, { recursive: true });
  writeFileSync(
    join(folder, name),
    '## Current state\n<!-- orch:paused {"plan": "waiting"} -->\n' + table,
  );
}
const sharedItem =
  "| ID | Item | State | Needs owner |\n| --- | --- | --- | --- |\n| shared | First | pending | no |\n";

for (const [ref, plan] of [
  ["123", "123.md"],
  ["null", "None.md"],
  ["' paused '", "paused.md"],
] as const) {
  await test(`R3 F1: matches a plan slug only for the original string (${ref})`, (t) => {
    compare(t, [], heading + active.replace("pending-ref", ref) + recorded, undefined, (home) =>
      writePausedPlan(home, plan),
    );
  });
}

await test("R3 F2: an inaccessible plans path defers before observation", (t) => {
  const home = seed(t, heading + active);
  const blocked = join(home, "blocked");
  const plans = join(blocked, "plans");
  mkdirSync(plans, { recursive: true });
  chmodSync(blocked, 0o000);
  try {
    assert.deepEqual(runFollowups(args(home, ["--plans-dir", plans]), { home }), {
      status: "defer",
      reason: "unreadable pause state needs Python",
    });
    assert.equal(bytes(home, "assets.yaml")?.toString(), heading + active);
  } finally {
    chmodSync(blocked, 0o700);
  }
});

await test("paused legacy item tables use their Ref column", (t) => {
  const body =
    "| Item | State | Needs owner | Ref |\n| --- | --- | --- | --- |\n| First | pending | no | pending-ref |\n";
  const out = compare(t, [], heading + active + recorded, undefined, (home) => {
    writePausedPlan(home, "p.md", body);
  });
  assert.ok(out.includes("action: hold plan p until the owner resumes it"));
});

await test("an irregular legacy item table defers before observation", (t) => {
  const home = seed(t, heading + active);
  writePausedPlan(
    home,
    "p.md",
    "| Item | State | Needs owner |\n| --- | --- | --- |\n| First | pending |\n",
  );
  assert.deepEqual(runFollowups(args(home, []), { home }), {
    status: "defer",
    reason: "legacy plan items need Python",
  });
  assert.equal(bytes(home, "assets.yaml")?.toString(), heading + active);
});

await test("R3 F4: competing holds are checked in plan stem order", (t) => {
  compare(
    t,
    [],
    heading + active.replace("pending-ref", "shared") + recorded,
    undefined,
    (home) => {
      writePausedPlan(home, "a-1.md", sharedItem);
      writePausedPlan(home, "a.md", sharedItem);
    },
  );
});

for (const [id, kind] of [
  ["antigravity", undefined],
  ["antigravity", "antigravity"],
  ["gemini-pro", undefined],
] as const) {
  await test(`successor R1 F1: infer Google readiness from ${id} with probe ${kind ?? "absent"}`, (t) => {
    const pool = `providers:\n  - id: ${id}\n    status: ok\n`;
    const probe = kind === undefined ? "" : `    probe:\n      kind: ${kind}\n`;
    const unprobed =
      "    groups:\n      - name: candidate\n        unprobed: true\n        models: [gemini-pro]\n";
    const assets = heading.replace(provider, pool + probe + unprobed) + active + recorded;
    compare(t, ["--due"], assets, undefined, (home) => {
      writeFileSync(
        join(home, "catalog.yaml"),
        "models:\n  - id: gemini-pro\n    family: google\n    rating: rated\n",
      );
    });
  });
}

for (const [aliases, route] of [
  ["[route]", "Route"],
  ["{t3: [route]}", "ROUTE"],
  ["{other: route}", "route"],
  ["{t3: route}", "codex"],
  ["{t3: route}", "unknown"],
] as const) {
  void test(`followup uses shared quota and displays ${route} for ${aliases}`, (t) => {
    const yaml =
      heading.replace("    status:", `    aliases: ${aliases}\n    status:`) +
      active.replace("needs: any", "needs: provider:codex/gpt-5.4") +
      recorded;
    compare(t, ["--due", "--available", `${route}:gpt-5.4`], yaml, undefined, undefined, "t3");
  });
}

void test("ambiguous listing never stamps or locks assets", (t) => {
  const yaml =
    heading.replace(
      "followups:",
      "    aliases: [route]\n  - id: second\n    aliases: [Route]\nfollowups:",
    ) + active;
  const home = seed(t, yaml);
  const before = readdirSync(home);
  assert.equal(runFollowups(args(home, []), { home, env: { HOME: home } }).status, "defer");
  assert.deepEqual(readdirSync(home), before);
  assert.equal(readFileSync(join(home, "assets.yaml"), "utf8"), yaml);
});

for (const [mode, ref] of [
  [["--add", "--ref"], "https://fixture:secret@github.com/acme/repo/pull/17?token=secret#diff"],
  [["--rekey", "pending-ref"], "--ref=https://github.com/acme/repo/pull/17?token=secret#diff"],
  [["--done"], "https://github.com/acme/repo/pull/17"],
  [["--restore"], "https://github.com/acme/repo/pull/17"],
] as const) {
  void test(`URL ref parity for ${mode[0]}`, (t) => {
    const url = "https://github.com/acme/repo/pull/17";
    const usesSelector = mode[0] === "--done" || mode[0] === "--restore";
    const yaml =
      heading + active.replace("pending-ref", usesSelector ? url : "pending-ref") + recorded;
    compare(
      t,
      [...mode, ref],
      mode[0] === "--restore" ? heading + active + recorded : yaml,
      archived.replace("old-ref", url),
    );
  });
}

for (const [name, file] of [
  ["plain offers", "codex:gpt-5.4 # local offer\n"],
  [
    "capabilities",
    JSON.stringify({
      providers: [
        { providerInstanceId: "codex", canRunChildTask: true, models: [{ id: "gpt-5.4" }] },
      ],
    }),
  ],
  ["empty offers", "# no offers\n"],
  ["invalid JSON", "{invalid"],
  ["missing", undefined],
] as const) {
  void test(`available file parity for ${name}`, (t) => {
    compare(t, ["--due", "--available", "@offers"], heading + active, undefined, (home) => {
      if (file !== undefined) writeFileSync(join(home, "offers"), file);
    });
  });
}

const pauseRows = [
  "| ID | Item | State | Needs owner | Ref | Threads |",
  "| --- | --- | --- | --- | --- | --- |",
  "| one | First | pending | no | acme/repo#17 | row-thread |",
  "",
].join("\n");
for (const [name, ref, thread, snapshot] of [
  ["qualified URL", "https://github.com/acme/repo/pull/17", "", false],
  ["another repository", "'other/repo#17'", "", false],
  ["row thread", "unrelated", "row-thread", false],
  ["snapshot ref", "alias-ref", "", true],
  ["snapshot thread", "unrelated", "snapshot-thread", true],
] as const) {
  void test(`paused followup uses ${name}`, (t) => {
    const entry = active.replace("pending-ref", ref) + (thread ? `    thread: ${thread}\n` : "");
    compare(t, [], heading + entry + recorded, undefined, (home) => {
      writePausedPlan(home, "p.md", pauseRows);
      if (snapshot)
        writeFileSync(
          join(home, "plans", "p.threads.json"),
          JSON.stringify({
            repo: "repo",
            threads: [
              { id: "snapshot-thread", ref: "alias-ref", state: "running", role: "implementer" },
            ],
          }),
        );
    });
  });
}

for (const [stamp, now] of [
  ["2026-12-18T11:20:30+0100", "2026-12-25T10:20:30.000001Z"],
  ["2026-12-18T10:20:30.000001Z", "2026-12-25T10:20:30.000001Z"],
  ["2026-12-18T10:20:30.000002Z", "2026-12-25T10:20:30.000001Z"],
  ["0099-01-01T12:00:00+00:00", "2026-12-25T10:20:30-0000"],
] as const) {
  void test(`archive timestamp parity for ${stamp} at ${now}`, (t) => {
    compare(t, ["--expire", "--now", now], heading + active + `    recorded_at: '${stamp}'\n`);
  });
}

for (const aliases of ["[route]", "{t3: route}"]) {
  for (const full of [false, true]) {
    void test(`alias need matches its shared pool for ${aliases}, full=${full}`, (t) => {
      const yaml =
        heading.replace("    status:", `    aliases: ${aliases}\n    status:`) +
        active.replace("needs: any", "needs: provider:route/gpt-5.4") +
        recorded;
      compare(
        t,
        ["--available", "route:gpt-5.4", ...(full ? ["--full"] : [])],
        yaml,
        undefined,
        undefined,
        "t3",
      );
    });
  }
}

for (const aliases of ["[route]", "{t3: route}", "{t3: [route]}"]) {
  for (const need of ["route", "ROUTE", "codex"]) {
    for (const flags of [[], ["--due"], ["--full"], ["--due", "--full"]]) {
      void test(`asset readiness keeps raw ${need} for ${aliases} ${flags.join(" ")}`, (t) => {
        const yaml =
          heading.replace("    status:", `    aliases: ${aliases}\n    status:`) +
          active.replace("needs: any", `needs: provider:${need}/gpt-5.4`) +
          recorded;
        compare(t, flags, yaml, undefined, undefined, "t3");
      });
    }
  }
}
