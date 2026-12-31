import assert from "node:assert/strict";
import { readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import {
  copies,
  envFor,
  noIO,
  NOW,
  probeWithoutPython,
  python,
  sample,
  snapshot,
} from "../../host/probe-argv.fixture.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { applyDiscoveryBridge, prepareBridgeArgv } from "../../slice-router/bridge-discovery.ts";
import { runNodePorted } from "../../slice-router/wire-node.ts";
import { runDiscover } from "../ops/discover.ts";
import { runProbeCommand } from "./probe.ts";

const availability = {
  answered: [
    { name: "inline tolerates incomplete pairs", raw: "junk, :model, codex: , codex:m", exit: 3 },
    { name: "inline ignores entries without a colon", raw: "codex", exit: 0 },
    { name: "Unicode text separators", text: "unused:m\u0085codex:m", exit: 3 },
    { name: "empty text", text: "# empty\n", exit: 0 },
    { name: "text and comments", text: "claude-unknown:m # ignored\r\ncodex:m , junk\n", exit: 3 },
    {
      name: "capabilities JSON",
      text: JSON.stringify({
        providers: [
          { providerInstanceId: "codex", canRunChildTask: true, models: [{ id: "m" }] },
          { id: "claude", canRunChildTask: true, disabled: true, models: ["m"] },
        ],
      }),
      exit: 3,
    },
    { name: "mixed capabilities after refresh", text: "codex:m", capabilities: true, exit: 3 },
    { name: "malformed", text: "{not JSON", exit: 1 },
    { name: "no runnable provider", text: '{"providers":[]}', exit: 1 },
    { name: "unreadable", exit: 1 },
    { name: "invalid UTF-8", text: Buffer.from([0xff]), exit: 1 },
    { name: "empty filename", raw: "@ ", exit: 1 },
  ],
  deferred: [
    {
      name: "ambiguous discovery provider",
      text: '{"providers":[{"providerInstanceId":"","id":"codex","canRunChildTask":true,"models":["m"]}]}',
    },
    { name: "unsupported JSON document", text: '{"unexpected":["codex:m"]}' },
  ],
  never: [
    "capture with explicit availability",
    "read offers on help",
    "sample or write on invalid input",
  ],
} as const;

type AvailabilityCase = {
  name: string;
  text?: string | Buffer;
  raw?: string;
  capabilities?: boolean;
  exit: number;
};

for (const fixture of availability.answered as readonly AvailabilityCase[]) {
  void test(`probe availability parity: ${fixture.name}`, (t) => {
    const { ts, py } = copies(t, ["codex", "claude"]);
    for (const dir of [ts, py]) {
      if (fixture.text !== undefined) writeFileSync(join(dir, "offers"), fixture.text);
      if (fixture.capabilities === true) {
        const evidence = JSON.stringify({
          event: "failure",
          ts: NOW,
          harness: "h",
          provider_instance: "codex",
          field: "effort",
        });
        writeFileSync(join(dir, "ledger.jsonl"), (evidence + "\n").repeat(12));
      }
    }
    const args = ["--assets", "assets.yaml", "--now", NOW, "--available", fixture.raw ?? "@offers"];
    if (fixture.capabilities === true) args.push("--capabilities");
    const before = snapshot(ts);
    const expected = python(py, args);
    assert.equal(expected.exitCode, fixture.exit, expected.stdout + expected.stderr);
    if (fixture.capabilities === true)
      assert.match(expected.stdout, pythonRegex(String.raw`codex:.*\nadvisory:.*\naction:`));
    const sampled = t.mock.fn(() => {
      writeFileSync(join(ts, "sampled"), "codex\n");
      return { ok: true, result: sample } as const;
    });
    assert.deepEqual(
      runProbeCommand(args, {
        cwd: ts,
        env: envFor(ts),
        samplers: { codex: sampled, claude: noIO },
      }),
      expected,
    );
    assert.equal(sampled.mock.callCount(), fixture.exit === 3 ? 1 : 0);
    if (fixture.exit === 1) assert.deepEqual(snapshot(ts), before);
    assert.deepEqual(snapshot(ts), snapshot(py));
  });
}

for (const fixture of availability.deferred) {
  void test(`probe defers ${fixture.name} before provider I/O or writes`, (t) => {
    const { ts } = copies(t);
    writeFileSync(join(ts, "offers"), fixture.text);
    const args = ["--available=@offers", "--assets", "assets.yaml", "--now", NOW];
    const before = snapshot(ts);
    assert.equal(
      runProbeCommand(args, {
        cwd: ts,
        env: envFor(ts),
        samplers: { codex: noIO },
      }).status,
      "defer",
    );
    assert.deepEqual(snapshot(ts), before);
  });
}

void test("bridge captures omitted offers and auto-saves explicit capabilities before sampling", (t) => {
  const { ts, py } = copies(t, ["codex", "claude"]);
  const capabilities = JSON.stringify({
    providers: [{ providerInstanceId: "codex", canRunChildTask: true, models: ["m"] }],
  });
  writeFileSync(join(ts, "offers"), capabilities);
  writeFileSync(join(py, "offers"), capabilities);
  const env = {
    ...envFor(ts),
    AGENT_ORCHESTRATION_ASSETS: join(ts, "assets.yaml"),
    AO_DISCOVERY_FILE: join(ts, "cache.json"),
    AO_HARNESS_DISCOVERY_FILE: join(ts, "missing-capture-export"),
  };
  const args = ["--assets", "assets.yaml", "--now", NOW];
  const explicit = ["probe", ...args, "--avail=@offers"];
  const adapter = join(ts, "capture.sh");
  const trace = join(ts, "captured");
  writeFileSync(
    adapter,
    `#!/bin/sh
printf 'capture\\n' >> "${trace}"
cat "${join(ts, "offers")}"
`,
    { mode: 0o700 },
  );
  const read = () =>
    Buffer.from(
      readFileSync(join(ts, "assets.yaml"), "utf8") +
        `harnesses: {t3: {discovery_command: [${JSON.stringify(adapter)}]}}\n`,
    );
  const bridgeEnv = { ...env, AO_HARNESS_DISCOVERY_FILE: undefined };
  const autoSave = prepareBridgeArgv(explicit, { cwd: ts, env: bridgeEnv, read, stderr: noIO });
  assert.deepEqual(autoSave, { status: "run", argv: explicit });
  assert.ok(!readdirSync(ts).includes("captured"));
  assert.match(readFileSync(env.AO_DISCOVERY_FILE, "utf8"), pythonRegex('"source":\\s*"file"'));

  rmSync(env.AO_DISCOVERY_FILE);
  const injected = prepareBridgeArgv(["probe", ...args], {
    cwd: ts,
    env: bridgeEnv,
    read,
    stderr: noIO,
  });
  assert.equal(injected.status, "run");
  assert.deepEqual(injected.argv.slice(1), [...args, "--available", `@${env.AO_DISCOVERY_FILE}`]);
  assert.equal(readFileSync(trace, "utf8"), "capture\n");
  const cached = readFileSync(env.AO_DISCOVERY_FILE, "utf8");
  const expected = python(py, [...args, "--available=@offers"]);
  assert.equal(expected.exitCode, 3);
  const sampled = t.mock.fn(() => {
    assert.equal(readFileSync(env.AO_DISCOVERY_FILE, "utf8"), cached);
    writeFileSync(join(ts, "sampled"), "codex\n");
    return { ok: true, result: sample } as const;
  });
  assert.deepEqual(
    runProbeCommand(injected.argv.slice(1), {
      cwd: ts,
      env,
      samplers: { codex: sampled, claude: noIO },
    }),
    expected,
  );
  assert.equal(sampled.mock.callCount(), 1);
  assert.deepEqual(readFileSync(join(ts, "assets.yaml")), readFileSync(join(py, "assets.yaml")));
});

void test("changing the explicit offer after bridge admission defers with the original argv", async (t) => {
  const { ts, py } = copies(t, ["codex", "claude"]);
  const args = ["probe", "--assets=assets.yaml", "--now", NOW, "--avail=@offers"];
  for (const dir of [ts, py]) writeFileSync(join(dir, "offers"), "claude:m");
  const env = { ...envFor(ts), AGENT_ORCHESTRATION_ASSETS: join(ts, "assets.yaml") };
  const replace = (dir: string) => writeFileSync(join(dir, "offers"), "codex:m");
  const rerun = [...args];
  const stderr: string[] = [];
  const result = await runNodePorted(args, {
    env,
    cwd: ts,
    stderr: (text) => stderr.push(text),
    beforeRun: (argv, opts) => {
      const bridge = applyDiscoveryBridge(argv, opts);
      replace(ts);
      return bridge;
    },
  });
  assert.equal(result, undefined);
  assert.deepEqual(args, rerun);
  assert.ok(!readdirSync(ts).some((name) => name.endsWith(".sqlite")));
  assert.deepEqual(readFileSync(join(ts, "assets.yaml")), readFileSync(join(py, "assets.yaml")));
  replace(py);
  const prepared = prepareBridgeArgv(args, { env, cwd: ts, stderr: (text) => stderr.push(text) });
  assert.deepEqual(prepared, { status: "run", argv: rerun });
  const pythonResult = python(py, rerun.slice(1));
  assert.equal(pythonResult.exitCode, 3, pythonResult.stderr);
  assert.equal(readFileSync(join(py, "sampled"), "utf8"), "codex\n");
});

void test("capabilities JSON selects T3 scoped aliases before the Codex environment signal", (t) => {
  const { ts, py } = copies(t, ["codex", "claude"]);
  for (const cwd of [ts, py]) {
    const path = join(cwd, "assets.yaml");
    writeFileSync(
      path,
      readFileSync(path, "utf8").replace("id: codex", "id: codex\n    aliases: {t3: [route]}"),
    );
    writeFileSync(
      join(cwd, "offers"),
      '{"providers":[{"id":"route","canRunChildTask":true,"models":["m"]}]}',
    );
  }
  const signals = { CODEX_THREAD_ID: "fixture", T3CODE_THREAD_ID: undefined };
  const args = ["--assets", "assets.yaml", "--available=@offers", "--now", NOW];
  const expected = python(py, args, sample, signals);
  assert.equal(expected.exitCode, 3, expected.stderr);
  assert.deepEqual(
    runProbeCommand(args, {
      cwd: ts,
      env: { ...envFor(ts), ...signals },
      samplers: {
        codex: () => {
          writeFileSync(join(ts, "sampled"), "codex\n");
          return { ok: true, result: sample };
        },
        claude: noIO,
      },
    }),
    expected,
  );
  assert.deepEqual(snapshot(ts), snapshot(py));
});

void test("strict probe deferral preserves the previous auto-save and skip diagnostics", (t) => {
  const { ts } = copies(t);
  const assets = join(ts, "assets.yaml");
  const cache = join(ts, "discovery.json");
  const env = { ...envFor(ts), AGENT_ORCHESTRATION_ASSETS: assets, AO_DISCOVERY_FILE: cache };
  const argv = ["probe", "--available=@offers"];
  const offers = join(ts, "offers");
  const valid = { id: "codex", canRunChildTask: true, models: ["model"] };
  const cases = [
    { text: undefined, note: "cannot read offers" },
    {
      text: JSON.stringify({ providers: [{ ...valid, providerInstanceId: "" }] }),
      note: "capabilities JSON has odd provider shape",
    },
    {
      text: '{"unexpected":[]}',
      note: "plain pair lists without providers[] cannot update the shared discovery cache",
    },
    { text: '\ufeff{"providers":[]}', note: "offers (not valid JSON)" },
    { text: JSON.stringify({ providers: [valid, { ...valid, id: "Codex" }] }), note: "" },
  ];
  for (const { text, note } of cases) {
    if (text !== undefined) writeFileSync(offers, text);
    const stderr: string[] = [];
    assert.deepEqual(
      prepareBridgeArgv(argv, { cwd: ts, env, stderr: (line) => stderr.push(line) }),
      {
        status: "run",
        argv,
      },
    );
    assert.deepEqual(
      stderr,
      note === "" ? [] : [`note: skipped saving discovery cache (${note})\n`],
    );
    if (note === "") assert.match(readFileSync(cache, "utf8"), pythonRegex('"source":\\s*"file"'));
    else assert.ok(!readdirSync(ts).includes("discovery.json"));
  }
});

void test("discover --from keeps the shared decoder's odd-shape and BOM diagnostics", (t) => {
  const { ts } = copies(t);
  const env = { ...envFor(ts), AGENT_ORCHESTRATION_ASSETS: join(ts, "assets.yaml") };
  const cases = [
    [
      '{"providers":[{"id":"codex","providerInstanceId":"","canRunChildTask":true,"models":["m"]}]}',
      "capabilities JSON has odd provider shape",
    ],
    ['\ufeff{"providers":[]}', "offers (not valid JSON)"],
  ] as const;
  for (const [text, reason] of cases) {
    writeFileSync(join(ts, "offers"), text);
    const result = runDiscover(["--from", "offers"], { cwd: ts, env });
    assert.equal(result.exitCode, 1);
    assert.ok(result.stdout.includes(`invalid discovery payload: ${reason}`), result.stdout);
  }
});

void test("without Python, a Codex cache does not add a bridge harness prefix", (t) => {
  const { ts, py } = copies(t);
  const signals = { T3CODE_THREAD_ID: undefined, CODEX_THREAD_ID: "fixture" };
  const cache = join(ts, "discovery.json");
  const env = {
    ...envFor(ts),
    ...signals,
    AGENT_ORCHESTRATION_ASSETS: join(ts, "assets.yaml"),
    AO_DISCOVERY_FILE: cache,
  };
  writeFileSync(
    join(ts, "offers"),
    '{"providers":[{"id":"codex","canRunChildTask":true,"models":["m"]}]}',
  );
  assert.equal(
    runDiscover(["--from", "offers", "--harness", "codex"], { cwd: ts, env }).exitCode,
    0,
  );
  const before = readFileSync(cache);
  const args = ["--assets", "assets.yaml", "--now", NOW];
  const expected = python(py, args, null, signals);
  assert.equal(expected.exitCode, 0, expected.stderr);
  assert.ok(expected.stdout.includes("no sessions dir"));
  assert.deepEqual(probeWithoutPython(ts, args, env), {
    exitCode: expected.exitCode,
    stdout: expected.stdout.replaceAll(py, ts),
    stderr: expected.stderr,
  });
  assert.deepEqual(readFileSync(cache), before);
});
