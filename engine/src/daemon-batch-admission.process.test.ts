import assert from "node:assert/strict";
import { existsSync, mkdirSync, rmSync } from "node:fs";
import process from "node:process";
import test from "node:test";

import {
  call,
  connecting,
  friction,
  log,
  needsPython,
  setup,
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
  const { dir, settings, ask, boot, rows } = await setup(t, "off");
  mkdirSync(dir + "/sub");
  process.env.PATH = `relative:${process.env.PATH ?? ""}`;
  await boot();
  settings("off", pinned);
  // Without a context the daemon cannot compare interpreters, so the call itself is checked.
  const bare = (hello: Record<string, unknown>) => delete hello.context;
  const items = batch([unkeyed, call("severity", [], "query")], [dir, dir + "/sub"]);
  const replies = (await ask(
    items,
    connecting(() => undefined, bare),
  )) as unknown as Reply[];
  const message =
    "Python unavailable for deferred RPC; action: install python3 and restart the daemon";
  assert.deepEqual(
    replies.map(({ error }) => error),
    [
      { code: -32000, message },
      { code: -32000, message },
    ],
  );
  assert.equal(rows(), 0);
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
