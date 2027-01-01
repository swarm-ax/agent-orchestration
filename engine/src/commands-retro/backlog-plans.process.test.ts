import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { PROCESS_HANG_TIMEOUT_MS } from "../../tooling/process-timeout.fixture.ts";
import { pythonRegex } from "../parity/regex.ts";
import { runRetroCommand } from "./entry.ts";

const now = "2026-12-26T12:00:00Z";
const oracle = new URL("../../../skills/agent-orchestration/scripts/orch.py", import.meta.url)
  .pathname;
const table =
  "## Current state\n\n| ID | Item | State | PR / issue | Needs owner | Note | After | Threads |\n| --- | --- | --- | --- | --- | --- | --- | --- |\n";

function fixture(t: TestContext, enabled = true) {
  const cwd = fs.mkdtempSync(join(tmpdir(), "backlog-plans-"));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const assetsPath = join(cwd, "assets.yaml");
  const ledger = join(cwd, "events.jsonl");
  fs.writeFileSync(assetsPath, `preferences: {priority: {enabled: ${enabled}}}\n`);
  fs.writeFileSync(ledger, "");
  fs.mkdirSync(join(cwd, "planning"));
  const env = {
    HOME: cwd,
    PATH: process.env.PATH ?? "",
    CODEX_THREAD_ID: "fixture",
    LANG: "C.UTF-8",
  };
  const argv = [
    "--repo",
    "demo",
    "--assets",
    assetsPath,
    "--ledger",
    ledger,
    "--now",
    now,
    "--plans-dir",
    "planning",
  ];
  return {
    cwd,
    assetsPath,
    ledger,
    env,
    argv,
    write: (file: string, source: string | Buffer) => fs.writeFileSync(join(cwd, file), source),
  };
}

function parity(box: ReturnType<typeof fixture>, extra: string[], status = 0): string {
  const args = [...box.argv, ...extra];
  const expected = spawnSync("python3", [oracle, "backlog", ...args], {
    cwd: box.cwd,
    env: { ...box.env, AO_LEDGER_CACHE: "0", _AO_HANDED_OFF: "1", PYTHONDONTWRITEBYTECODE: "1" },
    encoding: "utf8",
    timeout: PROCESS_HANG_TIMEOUT_MS,
  });
  assert.ifError(expected.error);
  assert.equal(expected.status, status, expected.stderr);
  assert.deepEqual(runRetroCommand("backlog", args, box), {
    status: "handled",
    exitCode: expected.status,
    stdout: expected.stdout,
    stderr: expected.stderr,
  });
  return expected.stdout;
}

void test("all plans contribute readiness, blocking, owner interruptions and closure", (t) => {
  const box = fixture(t);
  box.write(
    "planning/a.md",
    table +
      "| base | Base | pending | example/demo#8 | no | [P2] effort=medium risk: low | | thread-a |\n" +
      "| child | Child | blocked on #8 | example/demo#9 | yes: waiting for #10 | [P1] | base | thread-b |\n" +
      "| done | Done | done | example/demo#20 | no | | | |\n" +
      "| fresh | Fresh closure | pending | example/demo#21 | no | | | |\n" +
      "| stale | Stale closure | pending | example/demo#22 | no | | | |\n" +
      '<!-- orch:paused {"item child":"waiting for example/demo#8 and example/demo#10"} -->\n',
  );
  box.write(
    "planning/b.md",
    table +
      "| other | Other | pending | example/demo#10 | no | | | |\n" +
      "| paused | Paused | pending | example/demo#11 | no | | | |\n" +
      '<!-- orch:paused {"ref example/demo#11":"waiting for example/demo#10"} -->\n',
  );
  box.write(
    "planning/c.md",
    table +
      "| closed | Closed | pending | example/demo#23 | no | | | |\n" +
      "<!-- orch:closed done -->\n",
  );
  box.write(
    "planning/ignored.log.md",
    table + "| ignored | History | pending | example/demo#24 | no | | | |\n",
  );
  box.write(
    ".forge-states.json",
    JSON.stringify({
      "example/demo": {
        "21": { state: "closed", ts: now },
        "22": { state: "merged", ts: "2026-12-01T00:00:00Z" },
      },
    }),
  );
  const rows = [20, 23].map((number) =>
    JSON.stringify({ event: "friction", repo: "demo", issue: "example/demo#" + number, ts: now }),
  );
  box.write("events.jsonl", rows.join("\n") + "\n");
  const out = parity(box, ["--full"]);
  assert.match(out, pythonRegex("#8:.*blocks 1 item"));
  assert.match(out, pythonRegex("#10:.*blocks 2 item"));
  assert.match(out, pythonRegex("#22: unverified"));
  assert.doesNotMatch(out, pythonRegex("^#2[0134]:", "m"));
});

void test("explicit path and slug use the implicit repo and filter diagnostics", (t) => {
  const box = fixture(t);
  box.write("planning/a.md", table + "| named | Named | pending | #7 | no | [P0] | | |\n");
  box.write("outside.md", table + "| outside | Outside | pending | #8 | no | [P1] | | |\n");
  box.write("planning/b.md", table + "| other | Other | pending | example/demo#9 | no | | | |\n");
  assert.match(parity(box, ["--plan", "a"]), pythonRegex("action: dispatch #7 next"));
  assert.match(parity(box, ["--plan", "./outside.md"]), pythonRegex("action: dispatch #8 next"));
});

void test("plan read errors with enabled and disabled Priority match before reading the ledger", (t) => {
  for (const enabled of [true, false]) {
    const box = fixture(t, enabled);
    box.write("planning/bad.md", Buffer.from([0xff]));
    const read = t.mock.method(fs, "readFileSync");
    syncBuiltinESMExports();
    try {
      const diagnostic = enabled
        ? pythonRegex("restore access to plan")
        : pythonRegex("unable to read backlog evidence");
      assert.match(parity(box, [], 1), diagnostic);
      assert.match(parity(box, ["--plan", "missing plan"], 1), diagnostic);
      assert.ok(!read.mock.calls.some(({ arguments: args }) => args[0] === box.ledger));
    } finally {
      read.mock.restore();
      syncBuiltinESMExports();
    }
  }
});

void test("range and Markdown refs use the plan repo and skip pull request URLs as candidates", (t) => {
  const box = fixture(t, false);
  box.write(
    "planning/a.md",
    "### Repository\n- example/demo\n\n" +
      table +
      "| range | Range | pending | #7-8, [PR](https://github.com/example/demo/pull/10) | no | [P3] | | |\n" +
      '<!-- orch:paused {"plan":"wait for #9","item range":"wait for #11"} -->\n',
  );
  box.write(
    "planning/b.md",
    "Repo: example/demo\n" +
      table +
      "| ready | Ready | pending | #9 | no | | | |\n" +
      "| separate | Separate | pending | #11 | no | | | |\n",
  );
  const out = parity(box, ["--full"]);
  assert.match(out, pythonRegex("#9: blocks 1 item"));
  assert.doesNotMatch(out, pythonRegex("#11: blocks"));
  assert.doesNotMatch(out, pythonRegex("^#10:", "m"));
  assert.match(parity(box, ["--plan", "a"]), pythonRegex("action: none"));
});

void test("a named external file replaces the directory plan of the same slug", (t) => {
  const box = fixture(t);
  box.write("planning/a.md", table + "| old | Old | pending | example/demo#7 | no | | | |\n");
  box.write("a.md", table + "| new | New | pending | #8 | no | | | |\n");
  const out = parity(box, ["--plan=a.md"]);
  assert.match(out, pythonRegex("action: dispatch #8 next"));
  assert.ok(!out.includes("#7"));
});

void test("UTF-8 plan prose, ref ranges, and pause reasons rank with or without plan filtering", (t) => {
  const box = fixture(t);
  const prose = "áéíóúñ—«»";
  box.write(
    "planning/revisión.md",
    `# ${prose}\n## Current state (${prose})\n` +
      table.slice(table.indexOf("|")) +
      `| base | ${prose} | pending — revisión | example/demo#7—8 | no | ${prose} [P0] | | hilo-á |\n` +
      `| child | ${prose} | blocked — revisión | [${prose}](https://github.com/example/demo/issues/9) | yes: revisión #7 | esfuerzo — #8 | base | hilo-ñ |\n` +
      '<!-- orch:paused {"item child":"revisi\\u00f3n — #7"} -->\n',
  );
  box.write(
    "planning/acción.md",
    table + "| other | Acción | pending | example/demo#10 | no | | | |\n",
  );
  for (const full of [[], ["--full"]]) {
    assert.match(parity(box, full), pythonRegex("action: dispatch #7 next"));
    assert.doesNotMatch(parity(box, [...full, "--plan", "revisión"]), pythonRegex("^#10:", "m"));
    assert.match(parity(box, [...full, "--plan=revisión"]), pythonRegex("^#9:", "m"));
  }
});

const cli = new URL("../cli.ts", import.meta.url).pathname;

function noPython(box: ReturnType<typeof fixture>, extra: string[] = []) {
  const result = spawnSync(process.execPath, [cli, "backlog", ...box.argv, ...extra], {
    cwd: box.cwd,
    env: { ...box.env, AO_ALLOW_PYTHON: "0" },
    encoding: "utf8",
    timeout: PROCESS_HANG_TIMEOUT_MS,
  });
  assert.ifError(result.error);
  return result;
}

void test("backlog matches Python with Deseret and long s in plan and pause text", (t) => {
  const box = fixture(t);
  const deseret = "\u{10400}";
  const longS = "\u017f";
  box.write(
    "planning/a.md",
    table +
      `| paused | ${deseret}${longS} | ${longS}cheduled | example/demo#7, ${deseret}${longS} | no | | | |\n` +
      `| ready | Example | ${longS}cheduled | example/demo#8 | no | | | |\n` +
      `| boundary | Example | done${deseret} | example/demo#9 | no | | | |\n` +
      `| ignored | Example | pending | ${deseret}#99 | no | | | |\n` +
      String.raw`<!-- orch:paused {"ref \ud801\udc00\u017f":"\ud801\udc00\u017f example/demo#8"} -->` +
      "\n",
  );
  const args = ["--full"];
  const expected = parity(box, args);
  assert.match(expected, pythonRegex("#8:.*blocks 1 item"));
  assert.match(expected, pythonRegex("action: dispatch #8 next"));
  assert.match(expected, pythonRegex("^#9:", "m"));
  assert.doesNotMatch(expected, pythonRegex("#99:"));
  const actual = noPython(box, args);
  assert.deepEqual([actual.status, actual.stdout, actual.stderr], [0, expected, ""]);
});

void test("backlog refuses unmodelled pause keys without writing with Python disabled", (t) => {
  const box = fixture(t);
  box.write(
    "planning/a.md",
    table + String.raw`<!-- orch:paused {"ref \ud801\udc50":"hold"} -->` + "\n",
  );
  const snapshot = () =>
    fs.readdirSync(box.cwd, { recursive: true, withFileTypes: true }).map((entry) => {
      const path = join(entry.parentPath, entry.name);
      return [path, entry.isFile() ? fs.readFileSync(path) : null];
    });
  const before = snapshot();
  const actual = noPython(box);
  assert.equal(actual.status, 1, actual.stderr);
  assert.equal(actual.stdout, "");
  assert.match(actual.stderr, pythonRegex("plan text|read differently"));
  assert.deepEqual(snapshot(), before);
});

void test("UTF-8 path diagnostics and the legacy line cap count code points", (t) => {
  const box = fixture(t, false);
  const dir = `${"ñ".repeat(75)}/${"é".repeat(75)}`;
  fs.mkdirSync(join(box.cwd, dir), { recursive: true });
  box.write(
    join(dir, "acción.md"),
    table + "| a | Acción | pending | example/demo#7 | no | | | |\n",
  );
  const extra = ["--plans-dir", dir];
  const argv = box.argv.slice(0, -2).map((arg) => {
    if (arg === box.assetsPath) return "assets.yaml";
    if (arg === box.ledger) return "events.jsonl";
    return arg;
  });
  const setup = { ...box, argv };
  const full = parity(setup, [...extra, "--full"]);
  const note = full.split("\n").find((line) => line.includes(dir));
  assert.ok(note !== undefined);
  assert.ok(note.length <= 350);
  assert.ok(Buffer.byteLength(note) > 350);
  assert.ok(parity(setup, extra).includes(dir));
  const longer = ["--plans-dir", "./".repeat(75) + dir];
  assert.match(
    parity(setup, longer),
    pythonRegex("rerun backlog with --full to show all missing forge refs"),
  );
  assert.ok(parity(setup, [...longer, "--full"]).includes(dir));
  assert.match(
    parity({ ...box, argv }, [...extra, "--plan", "inédita"], 1),
    pythonRegex("unable to read"),
  );
  assert.match(
    parity(fixture(t), ["--plan", "inédita"], 1),
    pythonRegex("restore access.*inédita"),
  );
});

void test("Latin-1 custom state prefixes, quoted aliases, and GIT_EDITOR match Python", (t) => {
  const box = fixture(t);
  fs.writeFileSync(
    box.assetsPath,
    [
      "preferences:",
      "  ledger:",
      '    repo_aliases: {orchard-old: orchard, "huerto-añejo": orchard}',
      "  board:",
      "    language: es",
      "    state_prefixes:",
      "      pending: [pending, pendiente]",
      "      done: [done, hecho, señalado]",
      "",
    ].join("\n"),
  );
  box.write(
    "planning/pruning.md",
    table +
      "| item-10 | Afilar | pendiente | example/orchard#10 | no | | | |\n" +
      "| item-11 | Limpiar | señalado | example/orchard#11 | no | | | |\n" +
      "| item-12 | Abonar | pendiente | example/orchard#12 | yes: ¿Hoy? | | item-10 | |\n",
  );
  box.write(
    "events.jsonl",
    JSON.stringify({
      event: "friction",
      repo: "huerto-añejo",
      issue: "example/orchard#10",
      ts: now,
    }) + "\n",
  );
  const setup = {
    ...box,
    env: { ...box.env, GIT_EDITOR: "true" },
    argv: [
      "--repo",
      "orchard",
      "--assets",
      box.assetsPath,
      "--ledger",
      box.ledger,
      "--now",
      now,
      "--plans-dir",
      "planning",
    ],
  };
  const out = parity(setup, []);
  assert.match(out, pythonRegex("#10:"));
  assert.doesNotMatch(out, pythonRegex("#11:"));
  assert.match(parity(setup, ["--plan", "pruning"]), pythonRegex("#10:"));
  fs.writeFileSync(
    box.assetsPath,
    "preferences:\n  board:\n    state_prefixes:\n      done: [done, done]\n",
  );
  assert.equal(runRetroCommand("backlog", setup.argv, setup).status, "defer");
});

void test("backlog allows launcher and native build-stamp env vars while deferring steering ones", (t) => {
  const box = fixture(t);
  box.write(
    "planning/pruning.md",
    table + "| item-10 | Afilar | pending | example/orchard#10 | no | | | |\n",
  );
  const setup = {
    ...box,
    env: {
      ...box.env,
      GIT_EDITOR: "true",
      AO_ENGINE: "ts",
      AO_PYTHON_CLI: "/opt/skill/scripts/orch.py",
      AO_BUILD_ENGINE_VERSION: "1.0.0",
      AO_BUILD_SOURCE_TREE: "deadbeef",
    },
    argv: [
      "--repo",
      "orchard",
      "--assets",
      box.assetsPath,
      "--ledger",
      box.ledger,
      "--now",
      now,
      "--plans-dir",
      "planning",
    ],
  };
  const out = parity(setup, []);
  assert.match(out, pythonRegex("#10:"));
  assert.match(parity(setup, ["--plan", "pruning"]), pythonRegex("#10:"));
  for (const [key, value] of [
    ["AO_LEDGER_CACHE", "0"],
    ["AO_NO_DAEMON", "1"],
    ["GIT_DIR", "/x"],
  ] as const) {
    assert.equal(
      runRetroCommand("backlog", setup.argv, {
        ...setup,
        env: { ...setup.env, [key]: value },
      }).status,
      "defer",
      `expected ${key} to defer`,
    );
  }
});

const unsupportedPlanText = [
  ["dotted I", "İ"],
  ["dotless i", "ı"],
  ["unassigned after the Deseret range", "\u{10450}"],
  ["Kelvin sign", "K"],
  ["letter added after Unicode 13", "\uA7D0"],
  ["non-BMP character", "😀"],
  ["non-ASCII whitespace", "\u00a0"],
  ["alternate line separator", "\u2028"],
  ["splitlines control", "\u000b"],
  [
    "Unicode URL authority in a pause key",
    '<!-- orch:paused {"ref https://demo／test#7":"hold"} -->',
  ],
  [
    "escaped casefold trap in a pause key",
    String.raw`<!-- orch:paused {"ref \u0130/demo#7":"hold"} -->`,
  ],
  [
    "escaped non-BMP character in a pause reason",
    String.raw`<!-- orch:paused {"plan":"\ud83d\ude00 #7"} -->`,
  ],
];

for (const [name, content] of unsupportedPlanText) {
  void test(`backlog defers for ${name} before reading the ledger`, (t) => {
    const box = fixture(t);
    box.write(
      "planning/a.md",
      table + "| a | Acción | pending | example/demo#7 | no | | | |\n" + content + "\n",
    );
    const read = t.mock.method(fs, "readFileSync");
    syncBuiltinESMExports();
    try {
      assert.equal(runRetroCommand("backlog", box.argv, box).status, "defer");
      assert.ok(!read.mock.calls.some(({ arguments: args }) => args[0] === box.ledger));
    } finally {
      read.mock.restore();
      syncBuiltinESMExports();
    }
  });
}

for (const locale of [
  { LC_ALL: "en_US.ISO-8859-1" },
  { LC_ALL: "C", PYTHONUTF8: "0" },
  { PYTHONIOENCODING: "latin-1" },
]) {
  void test(`backlog defers for ${JSON.stringify(locale)} before reading the ledger`, (t) => {
    const box = fixture(t);
    box.write("planning/a.md", table + "| a | Acción | pending | example/demo#7 | no | | | |\n");
    const read = t.mock.method(fs, "readFileSync");
    syncBuiltinESMExports();
    try {
      const env = { ...box.env, ...locale };
      assert.equal(runRetroCommand("backlog", box.argv, { ...box, env }).status, "defer");
      assert.ok(!read.mock.calls.some(({ arguments: args }) => args[0] === box.ledger));
    } finally {
      read.mock.restore();
      syncBuiltinESMExports();
    }
  });
}
