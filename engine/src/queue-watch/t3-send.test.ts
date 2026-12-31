import assert from "node:assert/strict";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";

import { createT3SendAdapter } from "./t3-send.ts";

// Input                         Answer                  Effect / forbidden effect
// Missing or unusable install   No adapter              No warning or command
// Configured/default home       Adapter, real DB path  No DB contents read
// DB absent                     Null DB path           No database created
// Active version changes        Use new binary         Never reuse old binary
// Version disappears            False, fixed reason    No fallback command
// Literal multiline notice      True on exit 0         No shell, text only on stdin
// Nonzero, signal, spawn error   False, safe reason     No CLI output in diagnostics
// Timeout, TERM exits 0         False after TERM       No success after deadline
// Timeout, TERM ignored         False after grace      No escalation; child may exit later

function fixture(t: TestContext, customHome = false) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "queue-watch-t3-send-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const env: NodeJS.ProcessEnv = { HOME: root, RESULT: join(root, "result") };
  const home = join(root, customHome ? "custom T3" : ".t3");
  if (customHome) env["T3CODE_HOME"] = home;
  const state = join(home, "runtime", "service-state.json");
  mkdirSync(dirname(state), { recursive: true });
  const reasons: string[] = [];
  return {
    root,
    home,
    state,
    reasons,
    result: join(root, "result"),
    activate(version: string) {
      writeFileSync(state, JSON.stringify({ activeVersion: version }));
    },
    install(version: string, body: string) {
      const binary = join(home, "runtime", "versions", version, "t3");
      mkdirSync(dirname(binary), { recursive: true });
      writeFileSync(binary, `#!${process.execPath}\nconst fs = require('node:fs');\n${body}\n`, {
        mode: 0o700,
      });
      return binary;
    },
    create(deadline = {}) {
      return createT3SendAdapter(env, (reason) => reasons.push(reason), deadline);
    },
  };
}

void test("an absent or invalid installation is silent", async (t) => {
  const fx = fixture(t);
  assert.equal(await fx.create(), null);
  writeFileSync(fx.state, "{");
  assert.equal(await fx.create(), null);
  fx.install("../outside", "process.exit(0)");
  fx.activate("../outside");
  assert.equal(await fx.create(), null);
  fx.activate("1.0.0");
  assert.equal(await fx.create(), null);
  assert.deepEqual(fx.reasons, []);
});

void test("the custom home supplies both the child context and the canonical database path", async (t) => {
  const fx = fixture(t, true);
  fx.install(
    "1.0.0",
    `
    fs.writeFileSync(process.env.RESULT, JSON.stringify({
      args: process.argv.slice(2), home: process.env.T3CODE_HOME, input: fs.readFileSync(0, "utf8")
    }));
  `,
  );
  fx.activate("1.0.0");
  const first = await fx.create();
  assert.ok(first);
  assert.equal(first.database, null);
  const db = join(fx.root, "actual.sqlite");
  writeFileSync(db, "opaque fixture contents");
  mkdirSync(join(fx.home, "userdata"));
  symlinkSync(db, join(fx.home, "userdata", "statev2.sqlite"));

  const adapter = await fx.create();
  assert.ok(adapter);
  assert.equal(adapter.database, db);
  const notice = "- café\n`literal` $(exit 42) ' \"\n";
  assert.equal(await adapter.send("thread-id", notice), true);
  assert.deepEqual(JSON.parse(readFileSync(fx.result, "utf8")), {
    args: ["thread", "send", "thread-id", "-"],
    home: fx.home,
    input: notice,
  });
  assert.deepEqual(fx.reasons, []);
});

void test("a live adapter follows activeVersion and never falls back after it disappears", async (t) => {
  const fx = fixture(t);
  fx.install("1.0.0", 'fs.writeFileSync(process.env.RESULT, "old");');
  const current = fx.install("2.0.0-nightly.123", 'fs.writeFileSync(process.env.RESULT, "new");');
  fx.activate("1.0.0");
  const adapter = await fx.create();
  assert.ok(adapter);
  assert.equal(await adapter.send("thread-id", "first"), true);
  assert.equal(readFileSync(fx.result, "utf8"), "old");
  fx.activate("2.0.0-nightly.123");
  assert.equal(await adapter.send("thread-id", "second"), true);
  assert.equal(readFileSync(fx.result, "utf8"), "new");
  rmSync(current);
  assert.equal(await adapter.send("thread-id", "third"), false);
  assert.deepEqual(fx.reasons, ["T3 executable unavailable"]);
});

void test("unsafe thread arguments and process failures produce fixed diagnostics", async (t) => {
  const fx = fixture(t);
  const binary = fx.install("1.0.0", "process.stderr.write(fs.readFileSync(0)); process.exit(7);");
  fx.activate("1.0.0");
  const adapter = await fx.create();
  assert.ok(adapter);
  assert.equal(await adapter.send("--help", "private notice"), false);
  assert.equal(await adapter.send("thread-id", "private notice"), false);
  fx.install("1.0.0", 'process.kill(process.pid, "SIGUSR2");');
  assert.equal(await adapter.send("thread-id", "private notice"), false);
  writeFileSync(binary, "#!/no-such-interpreter\n");
  assert.equal(await adapter.send("thread-id", "private notice"), false);
  assert.deepEqual(fx.reasons, [
    "Invalid T3 thread argument",
    "T3 send exited with code 7",
    "T3 send exited on SIGUSR2",
    "T3 send could not start",
  ]);
});

for (const ignoresTerm of [false, true]) {
  void test(`deadline sends only SIGTERM (ignoresTerm=${ignoresTerm})`, async (t) => {
    const fx = fixture(t);
    fx.install(
      "1.0.0",
      `
      process.on("SIGTERM", () => {
        fs.writeFileSync(process.env.RESULT, String(process.pid));
        if (!${ignoresTerm}) process.exit(0);
      });
      setTimeout(() => process.exit(0), 3000);
      setInterval(() => {}, 1000);
    `,
    );
    fx.activate("1.0.0");
    const adapter = await fx.create({ timeoutMs: 500, graceMs: 100 });
    assert.ok(adapter);
    assert.equal(await adapter.send("thread-id", "notice"), false);
    assert.deepEqual(fx.reasons, ["T3 send timed out"]);
    const pid = Number(readFileSync(fx.result, "utf8"));
    if (ignoresTerm) assert.doesNotThrow(() => process.kill(pid, 0));
  });
}
