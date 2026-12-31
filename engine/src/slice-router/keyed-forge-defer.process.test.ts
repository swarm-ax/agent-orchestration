import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  statSync,
  mkdirSync,
  readdirSync,
  renameSync,
  readFileSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import {
  ASSETS,
  bound,
  pass,
  adapted,
  adapter,
  add,
  approve,
  call,
  DEFERRED,
  fx,
  keyed,
  live,
  manual,
  operations,
  range,
  receipt,
  receipts,
  REF,
  state,
  store,
} from "./keyed-gates-fixture.test.ts";

// Where a keyed forge call can reach Python (#617). What the arguments, files, ledger or checkout
// decide does so before any adapter call, lock or file; what only the forge's answer decides never
// does, since a second engine would ask or change the forge again.
const pr = join(state, "pr.json");
const preflight = [...adapted, "--write-receipt", pr];
const queue = [...adapted, "--receipt", pr, "--operation", "queue"];
const tree = () => (readdirSync(state, { recursive: true }) as string[]).sort();
const serve = (more: object) =>
  writeFileSync(live, JSON.stringify({ ...range(), draft: true, ...more }));

const headerless = join(fx.dir, "headerless");
writeFileSync(headerless, readFileSync(adapter, "utf8").replace("#!/bin/sh\n", ""), {
  mode: 0o755,
});
const bare = (args: readonly string[]) => args.map((arg) => (arg === adapter ? headerless : arg));

// A `gh` that answers this pull request, and a real Python for the engine to hand over to.
const bin = join(fx.dir, "bin");
mkdirSync(bin);
const real = execFileSync("python3", ["-c", "import sys; print(sys.executable)"], {
  encoding: "utf8",
});
const pull = {
  number: 15,
  state: "open",
  draft: false,
  body: "",
  base: { ref: "main", sha: fx.base, repo: { full_name: "org/demo" } },
  head: { sha: fx.head },
};
const page = { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } };
const linked = { headRefOid: fx.head, baseRefName: "main", closingIssuesReferences: page };
writeFileSync(
  join(bin, "gh"),
  `#!/bin/sh\necho gh >> '${join(fx.dir, "calls")}'\ncase "$*" in\n` +
    `*closingIssues*) echo '${JSON.stringify({ data: { repository: { pullRequest: linked } } })}';;\n` +
    `*graphql*) echo '{"data":{"repository":{"mergeQueue":{"id":"q"}}}}';;\n` +
    `*git/ref*) echo '${JSON.stringify({ ref: "refs/heads/main", object: { type: "commit", sha: fx.base } })}';;\n` +
    `*) echo '${JSON.stringify(pull)}';;\nesac\n`,
  { mode: 0o755 },
);
const python = join(bin, "python3");
const handing = <T>(work: () => T): T => {
  symlinkSync(real.trim(), python);
  try {
    return work();
  } finally {
    unlinkSync(python);
  }
};
const BIN = { BIN: bin };
const github = [...manual, "--target", REF, "--adapter", "github", "--write-receipt", pr];
const stated = [...manual, "--target", REF, "--forge-state", live, "--write-receipt", pr];
const round = [
  ..."review-round --run-id rev-1 --result clean --evidence diff-ok --land --ref".split(" "),
  REF,
  ..."--reviewer claude:claude-opus-5-5@high --implementer codex:gpt-6-2-sol@low".split(" "),
  "--base",
  fx.base,
  "--head",
  fx.head,
  "--adapter",
  adapter,
];
const row = (event: string, more = {}) =>
  add({ ts: "2026-12-01T00:00:00Z", event, ref: REF, repo: "demo", ...more });
const corrected = () => {
  approve();
  row("identity-correction");
};
const saved = (args = preflight) => {
  approve();
  assert.equal(call(true, args).status, 0);
  rmSync(join(fx.dir, "calls"));
};

type Case = [args: readonly string[], before: () => void];
const FORESEEN: Record<string, Case> = {
  "an adapter without an interpreter line": [bare(preflight), approve],
  "that adapter in a review-round --land": [bare(round), () => undefined],
  "a ledger row under an adapter preflight": [preflight, corrected],
  "a review field only the locked decision reads": [
    preflight,
    () => {
      approve();
      const seen = { base: fx.base, head: fx.head, dirty: false, result: "clean" };
      row("review-round", { ...seen, run_id: "rev-16", round: 2, scope: "x" });
    },
  ],
  "a ledger row under a queue with its receipt": [
    queue,
    () => {
      saved();
      row("identity-correction");
    },
  ],
  "a ledger row under a queue whose range only its receipt names": [
    queue,
    () => {
      saved();
      writeFileSync(join(state, "ledger.jsonl"), "");
      row("identity-correction");
    },
  ],
  "a ledger row under a key whose stored result expired": [
    preflight,
    () => {
      saved(keyed(preflight));
      const kept = receipts()[0] ?? "";
      utimesSync(join(store, kept), 1, 1);
      rmSync(join(store, `lock-${kept.slice(0, 3)}`));
      row("identity-correction");
    },
  ],
  "a receipt whose base is not text": [
    queue,
    () => {
      saved();
      const kept = JSON.parse(readFileSync(pr, "utf8")) as object;
      writeFileSync(pr, JSON.stringify({ ...kept, base: 3 }));
    },
  ],
  "a ledger row under a one-call landing": [[...adapted, "--operation", "merge"], corrected],
  "a ledger row under a GitHub preflight": [github, corrected],
  "a ledger row under a --forge-state preflight": [stated, corrected],
  "that row after a new CI advisory, which the probe does not keep": [
    stated,
    () => {
      corrected();
      serve({ checks: [{ name: "build", status: "mystery" }] });
    },
  ],
  "a --forge-state only Python parses": [
    stated,
    () => {
      approve();
      writeFileSync(live, `{"x": ${"[".repeat(3000)}${"]".repeat(3000)}}`);
    },
  ],
};
for (const [label, [args, before]] of Object.entries(FORESEEN))
  void test(`${label}: Python gets the call before any adapter, lock or file`, () => {
    before();
    const prior = tree();
    assert.deepEqual(call(false, keyed(args), BIN), DEFERRED);
    assert.deepEqual(operations(), []);
    assert.deepEqual(tree(), prior);
    const handed = handing(() => call(false, keyed(args), BIN));
    const ran = operations();
    rmSync(state, { recursive: true, force: true });
    rmSync(join(fx.dir, "calls"), { force: true });
    mkdirSync(state);
    writeFileSync(join(state, "ledger.jsonl"), "");
    before();
    const alone = call(true, keyed(args), BIN);
    assert.deepEqual([handed.status, ran], [alone.status, operations()]);
  });

const HUGE = `{"name": "build", "status": "x", "n": ${"9".repeat(30)}}`;
const LATE: Record<string, () => void> = {
  "a check name outside this Unicode version": () => {
    serve({ checks: [{ name: "\u{1fadf}", status: "mystery" }] });
  },
  "an answer nested too deep": () => {
    writeFileSync(live, `{"x": ${"[".repeat(3000)}${"]".repeat(3000)}}`);
  },
  "a number JavaScript cannot hold": () => {
    writeFileSync(live, `${JSON.stringify(range()).slice(0, -1)}, "checks": [${HUGE}]}`);
  },
};
const INTERRUPTED =
  "action: inspect the interrupted mutation and its receipt before retrying with a fresh key\n";
for (const [label, answer] of Object.entries(LATE)) {
  void test(`${label}: the forge is asked once, and neither engine repeats the call`, () => {
    approve();
    answer();
    const args = keyed(preflight);
    const held = handing(() => call(false, args, BIN));
    assert.deepEqual(held, { status: 1, stdout: INTERRUPTED, stderr: "" });
    assert.deepEqual(operations(), ["read"]);
    assert.deepEqual(Object.keys(receipt()), ["fingerprint", "ledger"]);
    for (const engine of [false, true]) assert.deepEqual(call(engine, args), held);
    assert.deepEqual(operations(), ["read"]);
  });
  void test(`${label}: a stored success is not checked again by the other engine`, () => {
    approve();
    serve({});
    const args = keyed(preflight);
    assert.equal(call(false, args).status, 0);
    const kept = JSON.stringify(receipt());
    answer();
    const held = handing(() => call(false, args, BIN));
    assert.equal(held.status, 1);
    assert.ok(held.stdout.startsWith("action: check the live forge range"), held.stdout);
    assert.deepEqual(operations(), ["read", "read"]);
    assert.equal(JSON.stringify(receipt()), kept);
  });
}

// What a stored success needs Python for is found before the store is cleaned or locked.
const REPLAYS: Record<string, { args: readonly string[]; cause: () => void; alone?: false }> = {
  "land-check under an adapter that lost its interpreter line": {
    args: preflight,
    cause: () => writeFileSync(adapter, readFileSync(adapter, "utf8").replace("#!/bin/sh\n", "")),
  },
  "land-check under a new ledger row": {
    args: preflight,
    cause: () => row("identity-correction"),
    // Without Python the engine reads that row itself.
    alone: false,
  },
  "land-check with its receipt behind a link": {
    args: preflight,
    cause: () => {
      const [path, target] = [join(store, receipts()[0] ?? ""), join(state, "target")];
      renameSync(path, target);
      symlinkSync(target, path);
    },
  },
  "dispatch-check under a cap decision": {
    args: bound,
    cause: () => add({ event: "review-cap", repo: "demo", ref: "beds", decision: "close" }),
  },
  "review-round under a cap decision": {
    args: pass,
    cause: () => add({ event: "review-cap", repo: "demo", ref: "beds", decision: "close" }),
  },
};
for (const [label, { args, cause, alone }] of Object.entries(REPLAYS))
  void test(`${label}: a replay reaches Python with the store as it was`, () => {
    const whole = readFileSync(adapter);
    const seen = [false, true].map((handed) => {
      rmSync(state, { recursive: true, force: true });
      rmSync(join(fx.dir, "calls"), { force: true });
      mkdirSync(state);
      writeFileSync(fx.assets, ASSETS);
      writeFileSync(join(state, "ledger.jsonl"), "");
      if (args === preflight) approve();
      const first = call(false, keyed(args));
      assert.equal(first.status, 0, first.stdout + first.stderr);
      const kept = receipts()[0] ?? "";
      const old = join(store, `${"ab".repeat(32)}.json`);
      copyFileSync(join(store, kept), old);
      const mark = join(store, ".sweep");
      for (const path of [old, mark]) utimesSync(path, 1, 1);
      rmSync(join(store, `lock-${kept.slice(0, 3)}`));
      cause();
      try {
        if (!handed) {
          const [prior, ran] = [tree(), operations()];
          for (const allowed of alone === false ? ["1"] : ["1", "0"]) {
            const answer = call(false, keyed(args), { AO_ALLOW_PYTHON: allowed });
            assert.equal(answer.status, allowed === "1" ? DEFERRED.status : 1);
            assert.deepEqual([tree(), operations()], [prior, ran]);
            assert.equal(statSync(mark).mtimeMs, 1000);
          }
        }
        const answer = handed
          ? call(true, keyed(args))
          : handing(() => call(false, keyed(args), BIN));
        assert.equal(existsSync(old), false, "Python cleans the store");
        return { status: answer.status, stderr: answer.stderr, tree: tree(), ran: operations() };
      } finally {
        writeFileSync(adapter, whole);
      }
    });
    assert.deepEqual(seen[0], seen[1]);
  });

void test("a stored queue whose live answer the engine cannot read is not asked again by Python", () => {
  saved();
  const args = keyed(queue);
  assert.equal(call(false, args).status, 0);
  const [kept, asked] = [JSON.stringify(receipt()), operations()];
  LATE["an answer nested too deep"]?.();
  const held = handing(() => call(false, args, BIN));
  assert.equal(held.status, 1);
  assert.ok(held.stdout.startsWith("action: check the live forge range"), held.stdout);
  assert.deepEqual(operations(), [...asked, "read"]);
  assert.equal(JSON.stringify(receipt()), kept);
});

void test("a stored success whose check needs Python reaches it before the forge is asked", () => {
  approve();
  const args = keyed(preflight);
  const first = call(false, args);
  assert.equal(first.status, 0);
  row("identity-correction");
  const prior = tree();
  assert.deepEqual(call(false, args), DEFERRED);
  assert.deepEqual([operations(), tree()], [["read"], prior]);
  assert.deepEqual(
    handing(() => call(false, args, BIN)),
    first,
  );
  assert.deepEqual(operations(), ["read", "read"]);
});

void test("a commit the checkout lacks is fetched after the reservation, never by a probe", () => {
  // `git` notes each fetch and what the store then holds, and fails it.
  const absent = "ab".repeat(20);
  const fetched = join(fx.dir, "fetched");
  const git = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
  const shim = `#!/bin/sh\ncase " $* " in *" fetch "*) cat '${store}'/*.json >> '${fetched}'; echo >> '${fetched}'; exit 1;; esac\nexec '${git}' "$@"\n`;
  writeFileSync(join(bin, "git"), shim, { mode: 0o755 });
  try {
    const seen = [true, false].map((engine) => {
      rmSync(state, { recursive: true, force: true });
      rmSync(fetched, { force: true });
      mkdirSync(state);
      writeFileSync(join(state, "ledger.jsonl"), "");
      row("review-round", { base: fx.base, head: absent, dirty: false, result: "clean" });
      writeFileSync(live, JSON.stringify(range(absent)));
      const first = call(engine, keyed(preflight), BIN);
      // An empty line is a fetch that found no reservation.
      const stores = readFileSync(fetched, "utf8").split("\n").slice(0, -1);
      return { first, held: stores.map((text) => Object.keys(JSON.parse(text || "{}") as object)) };
    });
    assert.ok((seen[0]?.held.length ?? 0) > 0);
    assert.deepEqual(seen[0]?.held[0], ["fingerprint", "ledger"]);
    assert.deepEqual(seen[1], seen[0]);
  } finally {
    unlinkSync(join(bin, "git"));
  }
});

void test("a call with none of these causes stays native, and asks what Python asks", () => {
  for (const args of [preflight, github]) {
    const seen = [true, false].map((engine) => {
      rmSync(state, { recursive: true, force: true });
      rmSync(join(fx.dir, "calls"), { force: true });
      mkdirSync(state);
      writeFileSync(join(state, "ledger.jsonl"), "");
      approve();
      const first = call(engine, keyed(args), BIN);
      assert.equal(first.status, 0, first.stdout + first.stderr);
      const files = tree();
      assert.deepEqual(call(!engine, keyed(args), BIN), first);
      return { first, files, ran: operations() };
    });
    assert.deepEqual(seen[1], seen[0]);
  }
});

void test("the forge finds the key reserved from its first read on both engines", () => {
  const spy = join(fx.dir, "spy-read");
  const seen = join(fx.dir, "reserved");
  writeFileSync(
    spy,
    `#!/bin/sh\ncat > /dev/null\ncat '${store}'/*.json > '${seen}'\ncat '${live}'\n`,
    {
      mode: 0o755,
    },
  );
  const args = keyed(preflight.map((arg) => (arg === adapter ? spy : arg)));
  for (const engine of [true, false]) {
    rmSync(store, { recursive: true, force: true });
    rmSync(seen, { force: true });
    approve();
    assert.equal(call(engine, args).status, 0);
    const reserved = JSON.parse(readFileSync(seen, "utf8")) as object;
    assert.deepEqual(Object.keys(reserved), ["fingerprint", "ledger"]);
    assert.equal(receipts().length, 1);
  }
});
