import assert from "node:assert/strict";
import {
  chmodSync,
  renameSync,
  symlinkSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { afterEach, test } from "node:test";

import { fileFlock } from "../idempotency-store.ts";
import {
  adapted,
  approve,
  bound,
  call,
  checked,
  DEFERRED,
  fresh,
  fx,
  keyed,
  operations,
  pass,
  pick,
  receipts,
  state,
  store,
  written,
} from "./keyed-gates-fixture.test.ts";

// A receipts directory this user cannot write (#617): Python names it before the command runs, and
// the engine gives the same answer itself, with nothing run, written or handed over.
const REFUSED = {
  status: 1,
  stdout:
    "action: restore access to the idempotency receipts directory and check the mutation state before retrying\n",
  stderr: "",
};
const COMMANDS: Record<string, readonly string[]> = {
  scope: ["scope", "--base", fx.base],
  select: pick,
  "dispatch-check": bound,
  "review-round": pass,
  "land-check": checked,
  "land-check --adapter": [...adapted, "--write-receipt", join(state, "pr.json")],
  log: "log --event friction --category other --severity P3 --note slow --ref beds".split(" "),
};
const locked: string[] = [];
const close = (path: string, mode = 0o500) => {
  chmodSync(path, mode);
  locked.push(path);
};
const open = () => {
  for (const path of locked.splice(0)) chmodSync(path, 0o700);
};
afterEach(open);
const tree = () => (readdirSync(state, { recursive: true }) as string[]).sort();

for (const [name, args] of Object.entries(COMMANDS)) {
  void test(`${name}: a read-only receipts directory`, () => {
    for (const python of [true, false]) {
      approve();
      mkdirSync(store);
      close(store);
      const [prior, rows] = [tree(), written()];
      assert.deepEqual(call(python, keyed(args)), REFUSED);
      assert.deepEqual([tree(), written(), operations()], [prior, rows, []]);
      open();
      fresh();
    }
  });
}

void test("a receipts directory that cannot be created or entered", () => {
  close(state);
  for (const python of [true, false])
    assert.deepEqual(call(python, keyed(COMMANDS["scope"] ?? [])), REFUSED);
  // Behind a closed directory the engine leaves the ledger to Python first, so ask its store alone.
  close(state, 0o600);
  assert.deepEqual(call(true, keyed(COMMANDS["scope"] ?? [])), REFUSED);
  const reservation = { fingerprint: "f", ledger: join(state, "ledger.jsonl") };
  const alone = fileFlock(store, "k", 7, reservation, () => assert.fail("nothing runs"));
  assert.ok(alone && "message" in alone);
  assert.equal(`action: ${alone.message}\n`, REFUSED.stdout);
  open();
  mkdirSync(store);
  close(store, 0o000);
  for (const name of ["scope", "log"])
    for (const python of [true, false])
      assert.deepEqual(call(python, keyed(COMMANDS[name] ?? [])), REFUSED);
});

void test("a read-only directory answers a stored key until its next sweep", () => {
  const args = keyed(COMMANDS["scope"] ?? []);
  const first = call(false, args);
  assert.equal(first.status, 0, first.stdout + first.stderr);
  close(store);
  for (const python of [true, false]) assert.deepEqual(call(python, args), first);
  // Another key shares no lock file, so its lock cannot be created.
  for (const python of [true, false])
    assert.deepEqual(call(python, [...args.slice(0, -1), "other"]), REFUSED);
  utimesSync(join(store, ".sweep"), 1, 1);
  for (const python of [true, false]) assert.deepEqual(call(python, args), REFUSED);
  open();
  assert.equal(receipts().length, 1);
  rmSync(store, { recursive: true });
});

// Python cleans the store before it looks at the key, so what stops the cleaning stops the call.
const pr = join(state, "pr.json");
const queue = keyed([...adapted, "--receipt", pr, "--operation", "queue"]);
const inside = (name: string, mode: number, text = "") => {
  writeFileSync(join(store, name), text, { mode: 0o600 });
  if (mode !== 0o600) close(join(store, name), mode);
};
const swept = (seconds: number) => {
  writeFileSync(join(store, ".sweep"), "");
  utimesSync(join(store, ".sweep"), seconds, seconds);
};
const expired = "ab".repeat(32);
const settled = JSON.stringify({ fingerprint: "f", result: { status: 0, stdout: "", stderr: "" } });
const old = (mode: number) => {
  inside(`${expired}.json`, mode, settled);
  utimesSync(join(store, `${expired}.json`), 1, 1);
};
const now = () => Date.now() / 1000 - 60;
const STORES: Record<string, { before: () => void; refused: boolean }> = {
  "a store that cannot be listed": { before: () => close(store, 0o300), refused: true },
  "a sweep lock that cannot be opened": {
    before: () => inside(".sweep.lock", 0o400),
    refused: true,
  },
  "a store whose sweep mark cannot be written": {
    before: () => {
      inside(".sweep.lock", 0o600);
      close(store);
    },
    refused: true,
  },
  "that sweep lock under a sweep long past": {
    before: () => {
      swept(1);
      inside(".sweep.lock", 0o400);
    },
    refused: true,
  },
  "an expired receipt whose lock cannot be opened": {
    before: () => {
      old(0o600);
      inside(`lock-${expired.slice(0, 3)}`, 0o400);
    },
    refused: true,
  },
  "an expired receipt whose lock is a directory": {
    before: () => {
      old(0o600);
      mkdirSync(join(store, `lock-${expired.slice(0, 3)}`));
    },
    refused: true,
  },
  "a receipt that is a link to itself": {
    before: () => symlinkSync(`${expired}.json`, join(store, `${expired}.json`)),
    refused: true,
  },
  "an expired receipt behind a link, which goes without its target": {
    before: () => {
      old(0o600);
      renameSync(join(store, `${expired}.json`), join(state, "target"));
      symlinkSync(join(state, "target"), join(store, `${expired}.json`));
    },
    refused: false,
  },
  "a sweep mark of the future": {
    before: () => {
      swept(Date.now() / 1000 + 1000);
      inside(".sweep.lock", 0o400);
    },
    refused: true,
  },
  "a sweep mark that is a link to itself": {
    before: () => symlinkSync(".sweep", join(store, ".sweep")),
    refused: true,
  },
  "an expired receipt that cannot be read": { before: () => old(0o000), refused: true },
  "an expired receipt, which goes": { before: () => old(0o600), refused: false },
  "a store that cannot be listed, swept a minute ago": {
    before: () => {
      swept(now());
      close(store, 0o300);
    },
    refused: false,
  },
  "a sweep lock that cannot be opened, swept a minute ago": {
    before: () => {
      swept(now());
      inside(".sweep.lock", 0o400);
    },
    refused: false,
  },
};
for (const [label, { before, refused }] of Object.entries(STORES))
  void test(`${label}: a queue ${refused ? "asks no forge" : "runs once"} on either engine`, () => {
    const seen = [true, false].map((python) => {
      fresh();
      approve();
      const ready = call(true, [...adapted, "--write-receipt", pr]);
      assert.equal(ready.status, 0, ready.stdout + ready.stderr);
      const prior = operations().length;
      mkdirSync(store);
      before();
      const first = call(python, queue);
      const ran = operations().slice(prior);
      open();
      return { first, ran, tree: tree() };
    });
    assert.deepEqual(seen[1], seen[0]);
    if (refused) assert.deepEqual([seen[1]?.first, seen[1]?.ran], [REFUSED, []]);
    else assert.deepEqual([seen[1]?.first.status, seen[1]?.ran.at(-1)], [0, "queue"]);
  });

void test("a reservation past the retention still stops both engines before the forge", () => {
  for (const python of [true, false]) {
    fresh();
    approve();
    assert.equal(call(python, keyed(COMMANDS["land-check --adapter"] ?? [])).status, 0);
    const [path, ran] = [join(store, receipts()[0] ?? ""), operations()];
    const { fingerprint, ledger } = JSON.parse(readFileSync(path, "utf8")) as Record<
      string,
      string
    >;
    writeFileSync(path, JSON.stringify({ fingerprint, ledger }));
    for (const engine of [true, false]) {
      utimesSync(path, 1, 1);
      const held = call(engine, keyed(COMMANDS["land-check --adapter"] ?? []));
      assert.equal(held.status, 1);
      assert.ok(held.stdout.startsWith("action: inspect the interrupted mutation"), held.stdout);
      assert.deepEqual(operations(), ran);
    }
  }
});

void test("a store that cannot be cleaned stops the commands that lock or write a ledger", () => {
  for (const [name, args] of Object.entries(COMMANDS))
    for (const bar of [() => inside(".sweep.lock", 0o400), () => close(store, 0o300)]) {
      for (const python of [true, false]) {
        fresh();
        approve();
        mkdirSync(store);
        bar();
        const prior = written();
        assert.deepEqual(call(python, keyed(args)), REFUSED, `${name}, Python=${python}`);
        assert.deepEqual([written(), operations()], [prior, []], name);
        open();
        assert.deepEqual(receipts(), [], name);
      }
    }
});

void test("a lock behind a link is Python's to follow, and the store stays as it was", () => {
  const args = keyed([...adapted, "--write-receipt", pr]);
  for (const name of [".sweep.lock", "lock-825"]) {
    fresh();
    approve();
    mkdirSync(store);
    old(0o600);
    symlinkSync(join(state, "elsewhere"), join(store, name));
    const prior = tree();
    assert.deepEqual(call(false, args), DEFERRED, name);
    assert.deepEqual([tree(), operations()], [prior, []], name);
  }
});
