import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { assets, readDurability } from "./assets-path.ts";
import { keyed, settings } from "./daemon-rpc.ts";
import { planLine } from "./rpc-backend.ts";

const preference = (value: string) => `preferences:\n  daemon:\n    durability: ${value}\n`;

await test("keyed() recognizes abbreviated --idempotency-key prefixes before --", () => {
  const req = (argv: string[], method = "mutate") => ({
    jsonrpc: "2.0",
    id: 1,
    method,
    params: { command: "log", argv },
  });
  for (const argv of [
    ["--i=k"],
    ["--i", "k"],
    ["--id=k"],
    ["--id", "k"],
    ["--idempotency=k"],
    ["--idempotency-k=k"],
    ["--idempotency-key=k"],
    ["--id=a", "--idempotency-k=b"],
  ])
    assert.equal(keyed(req(argv)), true, argv.join(" "));
  for (const argv of [
    ["--event", "friction"],
    ["--note=--idempotency-k=k"],
    ["--", "--idempotency-key=k"],
    ["--", "--id=k"],
    ["--"],
    ["-i", "k"],
    ["--if-due"],
  ])
    assert.equal(keyed(req(argv)), false, argv.join(" "));
  assert.equal(keyed(req(["--idempotency-k=k"], "query")), false);
});

await test("planLine resolves durability from env when callerDurability has no assets path", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "ao-"));
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  const path = join(dir, "assets.yaml");
  writeFileSync(path, preference("on"));
  const req = {
    jsonrpc: "2.0",
    id: 1,
    method: "mutate",
    params: { command: "log", argv: ["--idempotency-key=k1"] },
  };
  const line = `${JSON.stringify({ env: { HOME: dir, AGENT_ORCHESTRATION_ASSETS: path }, cwd: dir })}\t${JSON.stringify(req)}`;
  const plan = planLine(line, req, { backend: "ts", pins: true, durable: false });
  assert.equal(plan.durable, true);
  assert.equal(plan.error, undefined);
  writeFileSync(path, "- a\n");
  const bad = planLine(line, req, { backend: "ts", pins: true, durable: false });
  assert.ok(bad.error?.includes("Cannot verify durability") === true, String(bad.error));
});

await test("R5: planLine prefers Cannot verify durability for ts and This call requires Python for python", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "ao-r5-"));
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  const path = join(dir, "assets.yaml");
  writeFileSync(path, "- a\n");
  const req = {
    jsonrpc: "2.0",
    id: 1,
    method: "mutate",
    params: { command: "log", argv: ["--idempotency-key=k1"] },
  };
  const ctx = {
    env: { HOME: dir, AGENT_ORCHESTRATION_ASSETS: path, AO_ALLOW_PYTHON: "0" },
    cwd: dir,
  };
  const line = `${JSON.stringify(ctx)}\t${JSON.stringify(req)}`;
  const tsPlan = planLine(line, req, { backend: "ts", pins: true, durable: false });
  assert.ok(tsPlan.error?.includes("Cannot verify durability") === true, String(tsPlan.error));
  const pyPlan = planLine(line, req, { backend: "python", pins: false, durable: false });
  assert.ok(pyPlan.error?.includes("This call requires Python") === true, String(pyPlan.error));
});

await test("assets() treats empty AGENT_ORCHESTRATION_ASSETS the same as unset", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "ao-"));
  const saved = { ...process.env };
  t.after(() => {
    process.env = saved;
    rmSync(dir, { recursive: true, force: true });
  });
  process.env.HOME = dir;
  delete process.env.AGENT_ORCHESTRATION_ASSETS;
  const expected = join(dir, ".config/agent-orchestration/assets.yaml");
  assert.equal(assets(), expected);
  process.env.AGENT_ORCHESTRATION_ASSETS = "";
  assert.equal(assets(), expected);
  process.env.AGENT_ORCHESTRATION_ASSETS = join(dir, "custom.yaml");
  assert.equal(assets(), join(dir, "custom.yaml"));
});

await test("readDurability follows each edit of the file and of the path", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "ao-"));
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  const [one, two] = [dir + "/one.yaml", dir + "/two.yaml"];
  writeFileSync(one, preference("on"));
  writeFileSync(two, preference("off"));
  for (const path of [one, two, one, two])
    assert.deepEqual(readDurability(path), { state: path === one ? "on" : "off" });
  writeFileSync(two, preference("on "));
  assert.deepEqual(readDurability(two), { state: "on" });
  assert.deepEqual(readDurability(dir + "/missing.yaml"), { state: "off" });
});

await test("R1: readDurability never caches errors across repeated reads of an unchanged broken file", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "ao-r1-"));
  const unreadable = join(dir, "unreadable.yaml");
  t.after(() => {
    if (existsSync(unreadable)) chmodSync(unreadable, 0o644);
    rmSync(dir, { recursive: true, force: true });
  });
  const cases: { name: string; path: string; expected: string; setup: () => void }[] = [
    {
      name: "non-mapping root",
      path: join(dir, "list.yaml"),
      expected: "expected a top-level mapping",
      setup: () => writeFileSync(join(dir, "list.yaml"), "- a\n"),
    },
    {
      name: "invalid UTF-8",
      path: join(dir, "bad-utf8.yaml"),
      expected: "not valid UTF-8",
      setup: () => writeFileSync(join(dir, "bad-utf8.yaml"), Buffer.from([0xff, 0xfe, 0xfd])),
    },
    {
      name: "unknown daemon.durability value",
      path: join(dir, "unknown.yaml"),
      expected: "invalid preferences.daemon.durability",
      setup: () => writeFileSync(join(dir, "unknown.yaml"), preference("maybe")),
    },
    ...(process.getuid?.() === 0
      ? []
      : [
          {
            name: "unreadable mode 000",
            path: unreadable,
            expected: "could not read the file",
            setup: () => {
              writeFileSync(unreadable, preference("on"));
              chmodSync(unreadable, 0o000);
            },
          },
        ]),
  ];
  for (const entry of cases) {
    entry.setup();
    const first = readDurability(entry.path);
    const second = readDurability(entry.path);
    assert.equal(first.state, "error", `${entry.name}: first read ${JSON.stringify(first)}`);
    assert.ok(first.reason.includes(entry.expected), `${entry.name}: ${first.reason}`);
    assert.deepEqual(second, first, `${entry.name}: second read must not cache error`);
  }
});

await test("settings(true) reads daemon settings without creating a settings cache file", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "ao-"));
  const saved = { ...process.env };
  const path = join(dir, "assets.yaml");
  process.env = { ...saved, HOME: dir, XDG_RUNTIME_DIR: dir, AGENT_ORCHESTRATION_ASSETS: path };
  t.after(() => {
    process.env = saved;
    rmSync(dir, { recursive: true, force: true });
  });
  writeFileSync(path, "preferences:\n  daemon:\n    mode: on\n");
  assert.equal((await settings(true)).enabled, true);
  assert.equal(existsSync(join(dir, "ao/d.sock.settings")), false);
});
