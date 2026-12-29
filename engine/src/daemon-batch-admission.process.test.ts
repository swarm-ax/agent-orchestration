import assert from "node:assert/strict";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import process from "node:process";
import test from "node:test";

import {
  call,
  connecting,
  friction,
  log,
  needsPython,
  setup,
  traceSync,
  trapPython,
  tree,
  type Reply,
} from "../tooling/daemon-durable.fixture.ts";

type Item = Record<string, unknown>;
const unkeyed = call("log", friction);
const silent = (item: Item): Item =>
  Object.fromEntries(Object.entries(item).filter(([name]) => name !== "id"));
const pinned = "  runtime:\n    slice_overrides:\n      severity: python\n";

/** `id` 7, 8, ... and alternating directories, unless the item is a notification. */
function batch(items: Item[], cwds: string[]): Item[] {
  return items.map((item, i) => ({
    ...item,
    ...("id" in item ? { id: 7 + i } : {}),
    cwd: cwds[i % cwds.length],
  }));
}

async function vetoed(t: Parameters<typeof setup>[0], owner = "daemon") {
  const box = await setup(t, "off");
  trapPython(box.dir);
  const sub = box.dir + "/sub";
  mkdirSync(sub);
  if (owner === "daemon") process.env.AO_ALLOW_PYTHON = "0";
  await box.boot();
  if (owner === "daemon") delete process.env.AO_ALLOW_PYTHON;
  else process.env.AO_ALLOW_PYTHON = "0";
  const send = async (
    items: Item[],
    cwds = [box.dir, sub],
    edit?: (hello: Record<string, unknown>) => void,
  ) =>
    (await box.ask(
      batch(items, cwds),
      connecting(() => undefined, edit),
    )) as unknown as Reply[];
  const clear = () => {
    rmSync(box.dir + "/ledger.jsonl", { force: true });
    rmSync(box.dir + "/.idempotency", { recursive: true, force: true });
  };
  return { ...box, sub, send, clear };
}

for (const owner of ["daemon", "caller"])
  await test(`a batch over two directories keeps every native answer, veto by the ${owner}`, async (t) => {
    const { dir, rows, send, clear } = await vetoed(t, owner);
    const severity = call("severity", [], "query");
    const cases: [string, Item[], number][] = [
      ["keyed log + query", [log("mix"), severity], 1],
      ["keyed log + keyed log", [log("mix"), log("mix2")], 2],
      ["keyed log + unkeyed log", [log("mix"), unkeyed], 2],
      ["unkeyed log + keyed log", [unkeyed, log("mix")], 2],
      ["three keyed logs", [log("a"), log("b"), log("c")], 3],
      ["keyed log + slow help", [log("mix"), call("land-check", ["--help"])], 1],
      ["queries", [severity, call("classify", ["--help"], "query")], 0],
    ];
    for (const [name, items, count] of cases) {
      const replies = await send(items);
      assert.deepEqual(
        replies.map((reply) => [reply.id, reply.result?.status]),
        items.map((_, i) => [7 + i, 0]),
        name + JSON.stringify(replies),
      );
      assert.equal(rows(), count, name);
      clear();
    }
    // The slow lane also splits a batch of one directory, and the keyed part still runs.
    const slow = await send([log("mix"), call("land-check", ["--help"])], [dir]);
    assert.deepEqual(
      slow.map((reply) => reply.result?.status),
      [0, 0],
      JSON.stringify(slow),
    );
    clear();
    // A batch that stays whole is refused by the executor, which names the step.
    const whole = await send([unkeyed, call("log", ["--nope"])], [dir]);
    assert.deepEqual(
      whole.map((reply) => reply.error?.message.split(";")[0]),
      ["batch includes a step", "step"].map((text) => `error: ${text} deferred to Python (log)`),
    );
    assert.equal(rows(), 0);
    // An invalid part is answered by itself, as before.
    const bad = await send([log("mix"), { id: 8, method: 7 }]);
    assert.deepEqual(
      bad.map((reply) => reply.result?.status ?? reply.error?.code),
      [0, -32600],
    );
    assert.equal(rows(), 1);
    clear();
    // The key belongs to its first directory: one row, and a conflict that no other part shares.
    const twice = await send([log("dup"), log("dup")]);
    assert.equal(twice[0]?.result?.status, 0);
    assert.equal(twice[1]?.error?.code, -32000);
    assert.ok(!twice[1].error.message.includes("Python"), twice[1].error.message);
    assert.equal(rows(), 1);
    // C26/C27: veto set only on daemon or only on caller refuses split deferring batch before writes.
    const beforeVeto = tree(dir);
    const vetoOnly = await send([log("v-only"), call("probe", [])]);
    assert.deepEqual(
      vetoOnly.map(({ id, error }) => ({ id, error })),
      [
        { id: 7, error: { code: -32000, message: needsPython } },
        { id: 8, error: { code: -32000, message: needsPython } },
      ],
    );
    assert.deepEqual(tree(dir), beforeVeto);
    assert.equal(existsSync(dir + "/python-ran"), false);
  });

await test("one part that needs Python refuses the whole batch before any write", async (t) => {
  const { dir, settings, send, remote, sub } = await vetoed(t);
  process.env.AO_ALLOW_PYTHON = "0";
  const refused: [string, Item][] = [
    ["probe []", call("probe", [])],
    ["log --nope", call("log", ["--nope"])],
    ["keyed log --nope", call("log", ["--nope", "--idempotency-key=no"])],
    ["keyed probe", call("probe", ["--idempotency-key=no"])],
    ["board", call("board", ["--json"], "query")],
  ];
  const before = tree(dir);
  const expect = async (name: string, items: Item[]) => {
    const replies = await send(items);
    assert.deepEqual(
      replies.map(({ id, error }) => ({ id, error })),
      batch(items, [dir])
        .filter((item) => "id" in item)
        .map(({ id }) => ({ id, error: { code: -32000, message: needsPython } })),
      name,
    );
    assert.deepEqual(tree(dir), before, name);
  };
  for (const [name, item] of refused)
    for (const good of [unkeyed, log("good")])
      for (const at of [0, 1, 2]) {
        const items: Item[] = [good, { ...good }, { ...good }];
        items[at] = item;
        await expect(`${name} at ${at}`, items);
        items[at] = silent(item);
        await expect(`${name} notification at ${at}`, items);
      }
  const notes = batch([silent(unkeyed), silent(call("probe", []))], [dir, sub]);
  assert.equal(await remote(JSON.stringify(notes)), "");
  assert.deepEqual(tree(dir), before);
  // TypeScript could answer this one, but its pin says Python.
  settings("off", pinned);
  before[dir + "/assets.yaml"] = tree(dir)[dir + "/assets.yaml"] ?? "";
  await expect("pinned severity", [unkeyed, call("severity", [], "query")]);
  assert.equal(existsSync(dir + "/python-ran"), false);
});

await test("a batch that needs a missing interpreter is refused before any write", async (t) => {
  const { dir, settings, ask, boot, rows, remote } = await setup(t, "off");
  const sub = dir + "/sub";
  mkdirSync(sub);
  const emptyBin = dir + "/no-python";
  mkdirSync(emptyBin);
  process.env.PATH = emptyBin;
  await boot();
  const message =
    "Python unavailable for deferred RPC; action: install python3 and restart the daemon";
  const expectRefused = async (name: string, items: Item[]) => {
    const before = tree(dir);
    const replies = (await ask(batch(items, [dir, sub]))) as unknown as Reply[];
    assert.deepEqual(
      replies.map(({ id, error }) => ({ id, error })),
      batch(items, [dir, sub])
        .filter((item) => "id" in item)
        .map(({ id }) => ({ id, error: { code: -32000, message } })),
      name + ": " + JSON.stringify(replies),
    );
    assert.deepEqual(tree(dir), before, name);
  };
  await expectRefused("keyed log + probe []", [log("k1"), call("probe", [])]);
  await expectRefused("keyed log + log --nope", [log("k1"), call("log", ["--nope"])]);
  await expectRefused("unkeyed log + probe []", [unkeyed, call("probe", [])]);
  await expectRefused("keyed log + probe [] notification", [log("k1"), silent(call("probe", []))]);
  for (const at of [0, 1, 2]) {
    const items: Item[] = [log("a"), log("b"), log("c")];
    items[at] = call("log", ["--nope"]);
    await expectRefused(`3-item log --nope at ${at}`, items);
  }
  // Tab-separated refused batch without interpreter also keeps all replies and writes nothing.
  const tabBatch = JSON.stringify(batch([log("t1"), call("probe", [])], [dir, sub])).replace(
    "},{",
    "},\t{",
  );
  const beforeTab = tree(dir);
  const tabReplies = JSON.parse((await remote(tabBatch, undefined, 30_000)) ?? "null") as Reply[];
  assert.deepEqual(
    tabReplies.map(({ id, error }) => ({ id, error })),
    [
      { id: 7, error: { code: -32000, message } },
      { id: 8, error: { code: -32000, message } },
    ],
    JSON.stringify(tabReplies),
  );
  assert.deepEqual(tree(dir), beforeTab);

  // A native split batch still runs without python3.
  const nativeReplies = (await ask(
    batch([log("ok1"), log("ok2")], [dir, sub]),
  )) as unknown as Reply[];
  assert.deepEqual(
    nativeReplies.map((r) => r.result?.status),
    [0, 0],
  );
  assert.equal(rows(), 2);
  rmSync(dir + "/ledger.jsonl", { force: true });
  rmSync(dir + "/.idempotency", { recursive: true, force: true });

  settings("off", pinned);
  // Without a context the daemon cannot compare interpreters, so the call itself is checked.
  const bare = (hello: Record<string, unknown>) => delete hello.context;
  const items = batch([unkeyed, call("severity", [], "query")], [dir, sub]);
  const replies = (await ask(
    items,
    connecting(() => undefined, bare),
  )) as unknown as Reply[];
  assert.deepEqual(
    replies.map(({ error }) => error),
    [
      { code: -32000, message },
      { code: -32000, message },
    ],
  );
  assert.equal(rows(), 0);
});

await test("R2: empty AGENT_ORCHESTRATION_ASSETS resolves to the default assets file", async (t) => {
  const { dir, ask, boot, remote } = await setup(t, "off");
  trapPython(dir);
  const sub = dir + "/sub";
  mkdirSync(sub);
  const cfgDir = dir + "/.config/agent-orchestration";
  mkdirSync(cfgDir, { recursive: true });
  writeFileSync(
    cfgDir + "/assets.yaml",
    "preferences:\n  daemon:\n    mode: on\n    durability: off\n",
  );
  process.env.AGENT_ORCHESTRATION_ASSETS = "";
  process.env.AO_ALLOW_PYTHON = "0";
  await boot();
  const reply = await ask(log("empty-assets-ok"));
  assert.equal(reply.error, undefined, JSON.stringify(reply));
  assert.equal(reply.result?.status, 0, JSON.stringify(reply));
  assert.equal(
    readFileSync(cfgDir + "/ledger.jsonl", "utf8")
      .trim()
      .split("\n").length,
    1,
  );
  assert.equal(
    readdirSync(cfgDir + "/.idempotency").filter((name) => name.endsWith(".json")).length,
    1,
  );
  // Refused batch with empty env reports veto reason, not "not a regular file".
  const refused = JSON.parse(
    (await remote(
      JSON.stringify(batch([log("e2"), call("probe", [])], [dir, sub])),
      undefined,
      30_000,
    )) ?? "null",
  ) as Reply[];
  assert.deepEqual(
    refused.map(({ id, error }) => ({ id, error })),
    [
      { id: 7, error: { code: -32000, message: needsPython } },
      { id: 8, error: { code: -32000, message: needsPython } },
    ],
  );
  // B19: old client sending hello.assets = cwd gets VERSION_SKEW instead of running against cwd.
  const skew = await remote(
    JSON.stringify(log("old-empty-cwd")),
    connecting(
      () => undefined,
      (hello) => {
        delete hello.durable;
        hello.assets = dir;
      },
    ),
    30_000,
  );
  assert.equal(skew, undefined);
  assert.equal(existsSync(dir + "/python-ran"), false);
});

await test("R3: refused and native batches with tabs, spaces, and CRLF keep all replies and ids", async (t) => {
  const { dir, sub, remote } = await vetoed(t);
  process.env.AO_ALLOW_PYTHON = "0";
  const items = batch([log("ws1"), call("probe", [])], [dir, sub]);
  const forms: [string, string][] = [
    ["comma-tab", JSON.stringify(items).replace("},{", "},\t{")],
    ["pretty-tab", JSON.stringify(items, null, "\t")],
    ["pretty-crlf", JSON.stringify(items, null, 2).replaceAll("\n", "\r\n")],
    ["spaced", JSON.stringify(items).replaceAll(",", ", ").replaceAll(":", ": ")],
  ];
  const before = tree(dir);
  for (const [name, raw] of forms) {
    const reply = await remote(raw, undefined, 30_000);
    assert.ok(reply !== undefined, name);
    const parsed = JSON.parse(reply) as Reply[];
    assert.deepEqual(
      parsed.map(({ id, error }) => ({ id, error })),
      [
        { id: 7, error: { code: -32000, message: needsPython } },
        { id: 8, error: { code: -32000, message: needsPython } },
      ],
      name + ": " + reply,
    );
    assert.deepEqual(tree(dir), before, name);
  }
  // C24/C25: tab + notification and all-notifications with tab.
  const tabNotif = JSON.stringify(
    batch([log("wn1"), silent(call("probe", []))], [dir, sub]),
  ).replace("},{", "},\t{");
  assert.deepEqual(
    (JSON.parse((await remote(tabNotif, undefined, 30_000)) ?? "null") as Reply[]).map(
      ({ id, error }) => ({
        id,
        error,
      }),
    ),
    [{ id: 7, error: { code: -32000, message: needsPython } }],
  );
  const allNotif = JSON.stringify(
    batch([silent(log("wn2")), silent(call("probe", []))], [dir, sub]),
  ).replace("},{", "},\t{");
  assert.equal(await remote(allNotif, undefined, 30_000), "");
  assert.deepEqual(tree(dir), before);
  // Preserve large integer ids across tab-separated batch refusal.
  const hugeRaw = JSON.stringify(items)
    .replace('"id":7', '"id":90071992547409931234')
    .replace("},{", "},\t{");
  const hugeReply = await remote(hugeRaw, undefined, 30_000);
  assert.ok(hugeReply?.includes('"id":90071992547409931234') === true, String(hugeReply));
  assert.ok(hugeReply.includes(needsPython), String(hugeReply));
  assert.deepEqual(tree(dir), before);

  // Native tab-formatted batch still succeeds.
  const nativeRaw = JSON.stringify(batch([log("n1"), log("n2")], [dir, sub]), null, "\t");
  const nativeReply = JSON.parse((await remote(nativeRaw, undefined, 30_000)) ?? "null") as Reply[];
  assert.deepEqual(
    nativeReply.map((r) => [r.id, r.result?.status]),
    [
      [7, 0],
      [8, 0],
    ],
  );
  assert.equal(existsSync(dir + "/python-ran"), false);
});

await test("R2/R3: missing or unreadable bridge.py or orch.py individually refuses split batches before effects", async (t) => {
  const cases: { name: string; rel: string; mode: "rm" | "chmod" }[] = [
    { name: "missing bridge.py", rel: "/engine/bridge.py", mode: "rm" },
    { name: "missing orch.py", rel: "/skills/agent-orchestration/scripts/orch.py", mode: "rm" },
    ...(process.getuid?.() === 0
      ? []
      : [
          { name: "unreadable bridge.py", rel: "/engine/bridge.py", mode: "chmod" as const },
          {
            name: "unreadable orch.py",
            rel: "/skills/agent-orchestration/scripts/orch.py",
            mode: "chmod" as const,
          },
        ]),
  ];
  const message =
    "Python unavailable for deferred RPC; action: install python3 and restart the daemon";
  for (const c of cases) {
    await t.test(c.name, async (st) => {
      const { dir, ask, boot } = await setup(st, "off");
      const sub = dir + "/sub";
      mkdirSync(sub);
      const target = dir + c.rel;
      if (c.mode === "rm") rmSync(target, { force: true });
      else {
        chmodSync(target, 0o000);
        st.after(() => {
          if (existsSync(target)) chmodSync(target, 0o644);
        });
      }
      await boot();
      for (const second of [call("probe", []), call("log", ["--nope"])]) {
        const before = tree(dir);
        const replies = (await ask(batch([log("nb"), second], [dir, sub]))) as unknown as Reply[];
        assert.deepEqual(
          replies.map(({ id, error }) => ({ id, error })),
          [
            { id: 7, error: { code: -32000, message } },
            { id: 8, error: { code: -32000, message } },
          ],
          c.name,
        );
        assert.deepEqual(tree(dir), before, c.name);
      }
    });
  }
});

await test("R4: split-batch dispatch reuses the admitted plan instead of re-reading config", async (t) => {
  const { dir, ask, boot, rows } = await setup(t, "off");
  trapPython(dir);
  const sub = dir + "/sub";
  mkdirSync(sub);
  const hook = dir + "/pin-after-first.mjs";
  const assetsFile = dir + "/assets.yaml";
  const pinnedYaml =
    "preferences:\n  daemon:\n    mode: on\n    durability: off\n  runtime:\n    slice_overrides:\n      log: python\n";
  writeFileSync(
    hook,
    `import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
let tripped = false;
const open = fs.openSync.bind(fs);
fs.openSync = (p, ...rest) => {
  const fd = open(p, ...rest);
  if (!tripped && String(p).endsWith("/ledger.jsonl")) {
    tripped = true;
    fs.writeFileSync(${JSON.stringify(assetsFile)}, ${JSON.stringify(pinnedYaml)});
  }
  return fd;
};
syncBuiltinESMExports();
`,
  );
  process.env.AO_ALLOW_PYTHON = "0";
  process.env.NODE_OPTIONS = `--import=${hook}`;
  await boot();
  delete process.env.NODE_OPTIONS;
  const replies = (await ask(batch([log("r4a"), log("r4b")], [dir, sub]))) as unknown as Reply[];
  assert.deepEqual(
    replies.map((r) => [r.id, r.result?.status]),
    [
      [7, 0],
      [8, 0],
    ],
    JSON.stringify(replies),
  );
  assert.equal(rows(), 2);
  // Prove the hook pinned log to Python during the first write: a follow-up call is refused.
  const after = await ask(log("r4c"));
  assert.deepEqual(after.error, { code: -32000, message: needsPython });
  assert.equal(existsSync(dir + "/python-ran"), false);
});

await test("R5/B17-B18: old hello without durable enforces confine, live durability barrier, and fail-closed", async (t) => {
  const { dir, settings, ask, boot, rows } = await setup(t, "off");
  trapPython(dir);
  traceSync(dir);
  const sub = dir + "/sub";
  mkdirSync(sub);
  process.env.AO_ALLOW_PYTHON = "0";
  await boot();
  const oldHello = (rel: boolean) => (hello: Record<string, unknown>) => {
    delete hello.durable;
    hello.cwd = dir;
    hello.assets = dir + "/assets.yaml";
    if (rel) {
      const ctx = hello.context as { env: Record<string, string> };
      ctx.env = { ...ctx.env, AGENT_ORCHESTRATION_ASSETS: "assets.yaml" };
    }
  };
  // B17: old hello + relative assets + durability:on on daemon started off -> barrier fsync LRD, 0 Python.
  settings("on");
  const ok = await ask(
    { ...log("old-durable"), cwd: sub },
    connecting(() => undefined, oldHello(true)),
  );
  assert.equal(ok.result?.status, 0, JSON.stringify(ok));
  assert.equal(rows(), 1);
  assert.deepEqual(readdirSync(sub), []);
  const syncs = readFileSync(dir + "/synced", "utf8");
  assert.ok(
    syncs.includes("ledger\n") && syncs.includes("receipt:") && syncs.includes("dir\n"),
    syncs,
  );
  // B18: old hello + corrupt assets -> fail-closed Cannot verify durability.
  writeFileSync(dir + "/assets.yaml", "- a\n");
  const bad = await ask(
    log("old-bad"),
    connecting(() => undefined, oldHello(false)),
  );
  assert.equal(bad.error?.code, -32000);
  assert.ok(bad.error.message.includes("Cannot verify durability"), bad.error.message);
  assert.equal(rows(), 1);
  // R5: old hello + relative assets + slice_overrides.log: python -> refused, sub stays empty.
  settings("off", "  runtime:\n    slice_overrides:\n      log: python\n");
  const pinnedReply = await ask(
    { ...log("old-rel-pin"), cwd: sub },
    connecting(() => undefined, oldHello(true)),
  );
  assert.deepEqual(pinnedReply.error, { code: -32000, message: needsPython });
  assert.deepEqual(readdirSync(sub), []);
  assert.equal(rows(), 1);
  assert.equal(existsSync(dir + "/python-ran"), false);
});

await test("a batch whose second part cannot verify its settings is refused before any write", async (t) => {
  const { dir, send } = await vetoed(t);
  const before = tree(dir);
  // Only the keyed part asks for a barrier that an unknown durability cannot promise.
  const edit = (hello: Record<string, unknown>) => {
    hello.durable = "error";
    hello.durable_error = "unknown; action: repair it and retry";
  };
  const replies = await send([unkeyed, log("late")], undefined, edit);
  const error = {
    code: -32000,
    message: "Cannot verify durability: unknown; action: repair it and retry",
  };
  assert.deepEqual(
    replies.map((reply) => reply.error),
    [error, error],
  );
  assert.deepEqual(tree(dir), before);
});
