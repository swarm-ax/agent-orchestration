import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import {
  symlinkSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import test, { type TestContext } from "node:test";

import { PROCESS_HANG_TIMEOUT_MS } from "../../../tooling/process-timeout.fixture.ts";
import { holdLockDb } from "../shared/lock-db.ts";
import { Deferral } from "../shared/result.ts";
import { appendStream } from "./ordered-store.ts";
import { AppendFailed, LEDGER_LOCK } from "./store.ts";

const scripts = new URL("../../../../skills/agent-orchestration/scripts/", import.meta.url)
  .pathname;
const version = spawnSync(
  "python3",
  ["-B", "-c", "import orch_ledger as l;print(l.installed_skill_version())"],
  { cwd: scripts, encoding: "utf8" },
).stdout.trim();
const oracle = `
import sys, orch_ledger as l, orch_store as s
from types import SimpleNamespace
path, layout, stream, _, count, limit=sys.argv[1:]
settings=SimpleNamespace(layout=layout,rotate_bytes=int(limit),usage_rotate_bytes=int(limit),optimistic_attempts=2)
store=s.JsonlStore(l,path,lambda:settings)
if int(count)>1 and not int(limit):
    print("ready",flush=True)
    sys.stdin.read()
for i in range(int(count)):
    usage=stream=="usage"
    event="usage" if usage else "review-round"
    rows=[dict(event=event,i=i)]
    if not usage:
        rows[0]["_ledger_order"]=999
        rows.append(dict(event="gate",i=i))
    s.uuid.uuid4=lambda:SimpleNamespace(hex=event+str(i))
    store.commit(usage,lambda:(rows,None),scan=False,paired=not usage)
`;
function sandbox(t: TestContext, files: Record<string, string>) {
  const dir = mkdtempSync(tmpdir() + "/ordered-");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const [suffix, data] of Object.entries(files)) writeFileSync(dir + "/ledger" + suffix, data);
  return dir;
}
function writer(dir: string, python: boolean, args: string[]) {
  const binary = process.env.AO_ORDERED_TEST_BINARY;
  const fixture = new URL("./ordered-writer.fixture.ts", import.meta.url).pathname;
  const [layout = "", stream = "", count = "1", limit = "0"] = args;
  return spawn(
    python ? "python3" : (binary ?? process.execPath),
    [
      ...(python ? ["-B", "-c", oracle] : binary !== undefined ? [] : [fixture]),
      dir + "/ledger",
      layout,
      stream,
      version,
      count,
      limit,
    ],
    {
      cwd: scripts,
      env: {
        PATH: process.env.PATH,
        HOME: dir,
        XDG_STATE_HOME: dir,
        XDG_CONFIG_HOME: dir,
        AO_HOST_ID: "h",
      },
    },
  );
}
async function result(child: ReturnType<typeof writer>) {
  let stdout = "",
    stderr = "";
  child.stdout.on("data", (chunk) => {
    stdout += String(chunk);
  });
  child.stderr.on("data", (chunk) => {
    stderr += String(chunk);
  });
  const [code] = (await once(child, "close")) as [number | null];
  return { code, stdout, stderr };
}
function tree(dir: string) {
  return Object.fromEntries(
    readdirSync(dir)
      .sort()
      .map((name) => [
        name,
        name.endsWith(".sqlite") ? "lock" : readFileSync(dir + "/" + name, "utf8"),
      ]),
  );
}
// Plain: no reservation. Switch: archive decision, then switch and batch bytes.
// Repair: trim only damaged suffixes. Missing history with usage: fail without guessing.
// A paired review stays together. Usage rotates independently. Commands never opt in here.
for (const [label, files, args] of [
  ["plain", { "": "broken" }, ["single", "review"]],
  ["empty", { ".order": "" }, ["single", "review"]],
  ["ordered", { ".order": "MM" }, ["single", "review"]],
  ["switch", { "": "before" }, ["split", "review"]],
  [
    "pair rotation",
    {
      ".order": "M",
      "": "old",
      ".rollup": '{"version":1,"through":"0000000000000007","sources":{}}',
    },
    ["single", "review", "2", "1"],
  ],
  ["split from plain", { "": "old" }, ["split", "usage"]],
  ["torn chunk", { ".order": "M" + "?".repeat(4097) }, ["single", "review"]],
  ["back", { ".order": "SS", ".usage.jsonl": "u", "": "d" }, ["single", "review"]],
  ["repair", { ".order": "MS??", ".usage.jsonl": "broken" }, ["split", "usage", "3", "1"]],
  ["garbage", { ".order": "??" }, ["single", "review"]],
  ["lost", { ".order": "??", ".usage.jsonl": "u" }, ["split", "review"]],
] as const) {
  await test("ordered store " + label, async (t) => {
    const run = async (python: boolean) => {
      const dir = sandbox(t, files);
      const out = await result(writer(dir, python, [...args]));
      if (label === "lost") {
        assert.equal(out.code, 1);
        assert.ok(out.stderr.includes("restore " + dir + "/ledger.order"));
      } else assert.deepEqual(out, { code: 0, stdout: "", stderr: "" });
      return tree(dir);
    };
    const expected = await run(true);
    assert.deepEqual(await run(false), expected);
  });
}
for (const engines of [
  [true, true],
  [false, false],
  [true, false],
  [false, true],
] as const) {
  await test("two writers " + engines.join("/"), async (t) => {
    const dir = sandbox(t, { ".order": "S" });
    const children = engines.map((python, i) =>
      writer(dir, python, ["split", i ? "usage" : "review", "64"]),
    );
    // Both interpreters must finish startup before either writer can reserve a byte.
    const done = Promise.all(children.map(result));
    try {
      await Promise.all(
        children.map(async (child) => {
          const signal = await Promise.race([once(child.stdout, "data"), once(child, "close")]);
          assert.equal(String(signal[0]), "ready\n");
        }),
      );
    } finally {
      for (const child of children) child.stdin.end();
    }
    for (const out of await done) assert.deepEqual(out, { code: 0, stdout: "ready\n", stderr: "" });
    const data = tree(dir);
    assert.equal(data["ledger.order"], "S".repeat(129));
    const orders = new Set<number>();
    for (const stream of ["ledger", "ledger.usage.jsonl"]) {
      const rows = (data[stream] ?? "")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as { i: number; _ledger_order: number });
      const width = stream === "ledger" ? 2 : 1;
      assert.equal(rows.length, 64 * width);
      for (const [j, row] of rows.entries()) {
        assert.equal(row.i, Math.floor(j / width));
        if (j % width === 0) orders.add(row._ledger_order);
        else assert.equal(row._ledger_order, rows[j - 1]?._ledger_order);
      }
    }
    assert.deepEqual(
      [...orders].sort((a, b) => a - b),
      Array.from({ length: 128 }, (_, i) => i + 2),
    );
  });
}

const split = { split: true, telemetry: false, rotateAt: 0, usageRotateAt: 0, durable: false };

await test("a mode change while waiting retries under decision then usage locks", (t) => {
  const dir = sandbox(t, { ".order": "S", "": "first" });
  const path = dir + "/ledger";
  const decision = path + LEDGER_LOCK;
  const usage = path + ".usage.jsonl" + LEDGER_LOCK;
  const trace: string[] = [];
  const locks = {
    lock<T>(name: string, work: () => T): T {
      if (trace.length === 0) writeFileSync(path + ".order", "SM");
      trace.push("+" + name);
      const held = holdLockDb(name);
      try {
        return work();
      } finally {
        held.release();
        trace.push("-" + name);
      }
    },
  };
  appendStream(path, { ...split, locks }, () => ['{"event":"gate"}\n']);
  const one = ["+" + decision, "-" + decision];
  const both = ["+" + decision, "+" + usage, "-" + usage, "-" + decision];
  assert.deepEqual(trace, existsSync("/proc/self/fdinfo") ? [...one, ...both, ...one] : both);
  assert.equal(readFileSync(path + ".order", "utf8"), "SMSS");
  assert.equal(readFileSync(path + ".archive-0000000000000001", "utf8"), "first");
  assert.equal(readFileSync(path, "utf8"), '{"_ledger_order":4,"event":"gate"}\n');
});
await test("admission may hold, interruption after reservation leaves a gap and never defers", (t) => {
  const dir = sandbox(t, { ".order": "S" });
  const path = dir + "/ledger";
  appendStream(path, { ...split, guard: () => false }, () => ['{"event":"gate"}\n']);
  assert.equal(readFileSync(path + ".order", "utf8"), "S");
  assert.throws(
    () =>
      appendStream(
        path,
        {
          ...split,
          ready: () => {
            throw new Error("interrupted");
          },
        },
        () => ['{"event":"gate"}\n'],
      ),
    AppendFailed,
  );
  assert.equal(readFileSync(path + ".order", "utf8"), "SS");
  assert.equal(tree(dir)["ledger"], "");
  appendStream(path, split, () => ['{"event":"gate"}\n']);
  assert.equal(readFileSync(path, "utf8"), '{"_ledger_order":3,"event":"gate"}\n');
});

for (const mode of ["S", "M", "S?"]) {
  await test(
    "unsafe usage destination defers before ready, switch or repair " + mode,
    async (t) => {
      const dir = sandbox(t, { "": "old", ".order": mode });
      const path = dir + "/ledger";
      symlinkSync("target", path + ".usage.jsonl");
      let ready = false;
      assert.throws(
        () =>
          appendStream(
            path,
            {
              ...split,
              telemetry: true,
              ready: () => {
                ready = true;
              },
            },
            () => ['{"event":"usage"}\n'],
          ),
        Deferral,
      );
      assert.equal(ready, false);
      assert.equal(readFileSync(path + ".order", "utf8"), mode);
      assert.equal(readFileSync(path, "utf8"), "old");
      assert.equal(existsSync(dir + "/target"), false);
      const out = await result(writer(dir, true, ["split", "usage"]));
      assert.equal(out.code, 0, out.stderr);
      assert.equal(
        readFileSync(dir + "/target", "utf8")
          .trim()
          .split("\n").length,
        1,
      );
    },
  );
}
await test("bad rollup precedes ready and reservation", (t) => {
  for (const mode of ["", "M", "S"]) {
    const path = sandbox(t, { "": "old", ".rollup": "bad", ".order": mode }) + "/ledger";
    let ready = false;
    assert.throws(
      () =>
        appendStream(
          path,
          {
            ...split,
            split: false,
            rotateAt: 1,
            ready: () => {
              ready = true;
            },
          },
          () => ['{"event":"gate"}\n'],
        ),
      Deferral,
    );
    assert.equal(ready, false);
    assert.equal(readFileSync(path + ".order", "utf8"), mode);
  }
});

await test("usage replaced by a FIFO at lock acquisition leaves the order untouched", (t) => {
  const dir = sandbox(t, { ".order": "S" });
  const path = dir + "/ledger";
  const locks = {
    lock<T>(name: string, work: () => T): T {
      const held = holdLockDb(name);
      try {
        if (name === path + ".usage.jsonl" + LEDGER_LOCK)
          assert.equal(
            spawnSync("mkfifo", [path + ".usage.jsonl"], { timeout: PROCESS_HANG_TIMEOUT_MS })
              .status,
            0,
          );
        return work();
      } finally {
        held.release();
      }
    },
  };
  assert.throws(
    () =>
      appendStream(
        path,
        { ...split, telemetry: true, locks, ready: () => assert.fail("unsafe destination") },
        () => ['{"event":"usage"}\n'],
      ),
    Deferral,
  );
  assert.equal(readFileSync(path + ".order", "utf8"), "S");
});
