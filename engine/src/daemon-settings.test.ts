import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { socketPath } from "./daemon-path.ts";
import { parsedSettings, withoutSettingsCache, type Settings } from "./daemon-settings.ts";

const bridge = fileURLToPath(new URL("../bridge.py", import.meta.url));

const daemon = (body: string): string => `preferences:\n  daemon:\n    ${body}\n`;
const fields = [
  "mode",
  "idle_exit_seconds",
  "http_port",
  "event_capacity",
  "group_commit_ms",
  "durability",
];
const scalars = [
  "",
  "null",
  "~",
  "Null",
  "true",
  "false",
  "True",
  "on",
  "off",
  "auto",
  '"on"',
  "'off'",
  '"5"',
  '""',
  "0",
  "-1",
  "1",
  "25",
  "26",
  "007",
  "+5",
  "1_000",
  "0x10",
  "1e3",
  "2.0",
  "2.5",
  ".5",
  "5.",
  "9007199254740993",
  "abc",
  "[1]",
  "[]",
  "{}",
  "{a: 1}",
  "&a 5",
  "!!int 5",
  "5 # comment",
  "5# not-a-comment",
];
// Text that is not an unquoted number: keys, quoted strings, words and comments.
const untouched =
  daemon("mode: on # release-٠\n    group_commit_ms: ٥") +
  'other: {"٥": "release-٠", "5": "release-0", label: build٥, quoted: "٥", zero: -0}\n';

// One input per script. Python lists them: Node's newer Unicode tables can add scripts that the
// reference does not read yet.
const listZeros =
  "import unicodedata as u; print(*(i for i in range(0x110000) if u.decimal(chr(i), None) == 0))";
const zeros = spawnSync("python3", ["-I", "-c", listZeros], { encoding: "utf8" })
  .stdout.trim()
  .split(" ")
  .map(Number);
const corpus = [
  "",
  "\n\n",
  "# daemon only in a comment\n",
  "daemon",
  "[daemon]\n",
  "- daemon\n- mode: on\n",
  '"daemon"\n',
  "null\n",
  "~\n",
  "{}\n",
  "daemon:\n  mode: on\n",
  ...[
    "",
    " null",
    " ~",
    " []",
    " {}",
    ' "str"',
    " str",
    " 1",
    " true",
    "\n  - daemon",
    "\n  other: 1",
  ].map((value) => `preferences:${value}\n`),
  ...["", " null", " []", " str", " 1", "\n    - mode: on", "\n    other: 1", " {mode: on}"].map(
    (value) => `preferences:\n  daemon:${value}\n`,
  ),
  "preferences: {daemon: {mode: on, http_port: 8080, group_commit_ms: 0, durability: on}}\n",
  "preferences: {daemon: {mode: on,\n  event_capacity: 7}}\n",
  "preferences:\n  daemon: {mode: auto,\n    idle_exit_seconds: 9,\n    durability: off}\n",
  "{preferences: {daemon: {mode: on}}}\n",
  '"preferences":\n  "daemon":\n    "mode": "on"\n',
  "\ufeff" + daemon("mode: on"),
  daemon("mode: on").replaceAll("\n", "\r\n"),
  daemon("mode: on").replaceAll("\n", "\r"),
  "---\n" + daemon("mode: on") + "...\n",
  "%YAML 1.2\n---\n" + daemon("mode: on # trailing"),
  daemon("mode: on\n    mode: off"),
  daemon("mode: off\n    mode: on"),
  daemon("mode: on") + "preferences: null\n",
  daemon("__proto__: {mode: on}"),
  daemon("constructor: 1\n    toString: 2"),
  "__proto__:\n  daemon:\n    mode: on\n",
  "preferences:\n  __proto__:\n    mode: on\n",
  "preferences:\n  daemon:\n    __proto__:\n      mode: on\n",
  "preferences: {__proto__: {daemon: {mode: on}}}\n",
  "preferences:\n\tdaemon:\n\t\tmode: on\n",
  "preferences:\n    daemon:\n  mode: on\n",
  "preferences:\n  daemon:\n    mode: on\n  : broken\n: [\n",
  "preferences: {daemon: {mode: on}\n",
  "preferences: [daemon, {mode: on}\n",
  'preferences:\n  daemon:\n    mode: "on\n',
  "@@@ daemon %%%\n}{][\n",
  daemon("group_commit_ms: 26\n    durability: maybe"),
  daemon("mode: on\n    http_port: 1") + "other:\n" + "  - item\n".repeat(20_000),
  `${"# daemon\n".repeat(20_000)}${daemon("mode: auto")}`,
  daemon("mode: on\n    group_commit_ms: ٥"),
  untouched,
  "preferences: {daemon: {group_commit_ms: -0, idle_exit_seconds: ١٢}}\n",
  ...zeros.flatMap((zero) => {
    const [nought, five] = [String.fromCodePoint(zero), String.fromCodePoint(zero + 5)];
    return [
      daemon(`group_commit_ms: ${five}`),
      daemon(`idle_exit_seconds: -${five}${nought}.${five}\n    event_capacity: 1${five}`),
    ];
  }),
  ...[
    "-0",
    "-00",
    "-05",
    "-0.0",
    "-0x",
    '"-0"',
    '"٥"',
    "[-0]",
    "٥.٠",
    "٠",
    "-٠",
    "-٠.٠",
    "１２",
    "²",
    "Ⅴ",
    "५0",
  ].flatMap((value) => fields.map((field) => daemon(`${field}: ${value}`))),
  ...fields.flatMap((field) => scalars.map((value) => daemon(`${field}: ${value}`))),
];

type Outcome = { settings: Settings } | { error: string };

const batchReferenceScript = [
  "import json, runpy, sys",
  "from pathlib import Path",
  "script = Path(sys.argv[1]).resolve().parents[1] / 'skills/agent-orchestration/scripts/orch_assets.py'",
  "assets = runpy.run_path(str(script))",
  "print(json.dumps([assets['daemon_settings'](assets['load_yaml'](doc)) for doc in json.loads(sys.stdin.read())]))",
].join("\n");

// The mapping parsedSettings applied to `bridge.py --settings` output before the port.
function decodeReference(raw: unknown[]): Outcome {
  const [mode, idle, port, capacity, delay, durability] = raw;
  if (durability !== "on" && durability !== "off")
    return {
      error: "Invalid durability; action: set preferences.daemon.durability to off or on",
    };
  if (typeof delay !== "number" || !Number.isInteger(delay) || delay < 0 || delay > 25)
    return {
      error:
        "Invalid delay; action: set preferences.daemon.group_commit_ms to an integer from 0 to 25",
    };
  const settings: Settings = {
    enabled: mode === "auto" || mode === "on",
    delay,
    durable: durability === "on",
    capacity: typeof capacity === "number" ? capacity : -1,
    idle: typeof idle === "number" ? idle : Number.NaN,
  };
  if (port !== null) settings.port = typeof port === "number" ? port : -1;
  return { settings };
}

function referenceBatch(inputs: readonly string[]): Outcome[] {
  const result = spawnSync("python3", ["-I", "-B", "-c", batchReferenceScript, bridge], {
    input: JSON.stringify(inputs),
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  assert.equal(result.status, 0, result.stderr);
  const rows = JSON.parse(result.stdout) as unknown[][];
  assert.equal(rows.length, inputs.length);
  return rows.map(decodeReference);
}

function referenceCli(input: string): Outcome {
  const result = spawnSync("python3", ["-I", "-B", bridge, "--settings"], {
    input,
    encoding: "utf8",
  });
  assert.equal(result.status, 0, result.stderr);
  return decodeReference(JSON.parse(result.stdout) as unknown[]);
}

function isolate(t: test.TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), "orch-set-"));
  const saved = { ...process.env };
  process.env.XDG_RUNTIME_DIR = dir;
  process.env.AGENT_ORCHESTRATION_ASSETS = join(dir, "assets.yaml");
  t.after(() => {
    process.env = saved;
    rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

// Drop the snapshot cache first so that a hit cannot hide a parser mismatch.
function parse(input: string): Outcome {
  writeFileSync(join(process.env.XDG_RUNTIME_DIR ?? "", "assets.yaml"), input);
  rmSync(socketPath() + ".settings", { force: true });
  try {
    return { settings: parsedSettings(input) };
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
}

await test(`parsedSettings matches bridge.py --settings on ${corpus.length} inputs`, (t) => {
  isolate(t);
  const expected = referenceBatch(corpus);
  for (const [index, input] of corpus.entries()) {
    assert.deepEqual(parse(input), expected[index], JSON.stringify(input.slice(0, 200)));
  }
  for (const probe of [
    untouched,
    daemon("mode: on"),
    daemon("durability: maybe"),
    daemon("group_commit_ms: 26"),
  ]) {
    assert.deepEqual(parse(probe), referenceCli(probe), JSON.stringify(probe));
  }
});

await test("parsedSettings needs no python3", (t) => {
  process.env.PATH = isolate(t);
  assert.equal(spawnSync("python3", ["--version"]).error?.message, "spawnSync python3 ENOENT");
  assert.deepEqual(parse(daemon("mode: on")), {
    settings: { enabled: true, delay: 2, durable: false, capacity: 4096, idle: 1800 },
  });
});

await test("a startup read writes no settings cache, and later reads write it again", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "ao-"));
  const env = process.env;
  const path = dir + "/assets.yaml";
  process.env = {
    ...env,
    HOME: dir,
    XDG_RUNTIME_DIR: dir,
    AGENT_ORCHESTRATION_ASSETS: path,
  };
  t.after(() => {
    process.env = env;
    rmSync(dir, { recursive: true, force: true });
  });
  const input = daemon("mode: on");
  writeFileSync(path, input);
  const cache = () => existsSync(dir + "/ao/d.sock.settings");
  await withoutSettingsCache(() => Promise.resolve(parsedSettings(input)));
  assert.equal(cache(), false);
  await assert.rejects(withoutSettingsCache(() => Promise.reject(new Error("refused"))));
  parsedSettings(input);
  assert.equal(cache(), true);
});
