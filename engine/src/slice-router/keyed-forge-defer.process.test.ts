import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { shellLine } from "../commands/landing/command.ts";
import { githubMarkerPath } from "../commands/landing/forge/markers.ts";
import { nodeStateFiles } from "../commands/landing/forge/state-files.ts";
import { cleanRow } from "../commands/landing/node-compositor-fixture.test.ts";
import {
  adapted,
  adapter,
  add,
  approve,
  ASSETS,
  bridge,
  call,
  DEFERRED,
  env,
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

// Where a keyed forge call can reach Python (#3565). What the arguments, files, ledger or checkout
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
writeFileSync(
  join(bin, "orch.py"),
  `#!/bin/sh\nexport AO_ENGINE\nexec python3 -IB '${bridge}' --cli "$@"\n`,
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
/** A review field that only the locked decision over the live range reads. */
const scoped = () => {
  approve();
  const seen = { base: fx.base, head: fx.head, dirty: false, result: "clean" };
  row("review-round", { ...seen, run_id: "rev-16", round: 2, scope: "x" });
};
const saved = (args = preflight) => {
  approve();
  assert.equal(call(true, args, BIN).status, 0);
  rmSync(join(fx.dir, "calls"));
};

type Case = [args: readonly string[], before: () => void];
const FORESEEN: Record<string, Case> = {
  "an adapter without an interpreter line": [bare(preflight), approve],
  "that adapter in a review-round --land": [bare(round), () => undefined],
  "a ledger row under an adapter preflight": [preflight, corrected],
  "a ledger row under a preflight that names its range": [
    [...preflight, "--base", fx.base, "--head", fx.head],
    () => row("identity-correction"),
  ],
  "a review field only the locked decision reads": [preflight, scoped],
  "that field between an older range and another item": [
    preflight,
    () => {
      add(cleanRow(REF, fx.base, fx.base, "rev-14"));
      scoped();
      add(cleanRow(REF.replace("15", "16"), fx.base, fx.base, "rev-17"));
    },
  ],
  "that field under a one-call landing": [[...adapted, "--operation", "merge"], scoped],
  "that field under a one-call GitHub landing": [
    [...github.slice(0, -2), "--operation", "merge"],
    scoped,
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
  "a receipt only Python parses": [
    queue,
    () => {
      saved();
      writeFileSync(pr, `{"x": ${"[".repeat(3000)}${"]".repeat(3000)}}`);
    },
  ],
  "a ledger row under a one-call landing": [[...adapted, "--operation", "merge"], corrected],
  "a ledger row under a GitHub preflight": [github, corrected],
  "a ledger row under a GitHub merge with its receipt": [
    [...github.slice(0, -2), "--receipt", pr, "--operation", "merge"],
    () => {
      saved(github);
      row("identity-correction");
    },
  ],
  "that row under a GitHub merge whose queue attempt is still open": [
    [...github.slice(0, -2), "--receipt", pr, "--operation", "merge"],
    () => {
      saved(github);
      const attempt = { target: REF, base_ref: "main", head: fx.head };
      const path = githubMarkerPath(
        nodeStateFiles(fx.repo),
        { adapter: "github", ledger: join(state, "ledger.jsonl") },
        new Map(Object.entries(attempt)),
        { cwd: fx.repo, env },
      );
      writeFileSync(path, JSON.stringify({ ...attempt, state: "pending", operation: "queue" }));
      row("identity-correction");
    },
  ],
  "a ledger row under a --forge-state preflight": [stated, corrected],
  "that row after a new CI advisory, which the probe does not keep": [
    stated,
    () => {
      corrected();
      serve({ checks: [{ name: "build", status: "mystery" }] });
    },
  ],
  // TypeScript would answer this one without a key: the live range is another plan's.
  "a plan over a live range": [
    [...github, "--plan-ref", "other"],
    () => {
      const identity = { version: 1, kind: "local", namespace: "demo", local_id: "beds" };
      const own = { ref: "beds", ref_identity: identity, base: fx.base, head: fx.head };
      row("implementation", { ...own, model: "gpt-5.4", role: "implementer" });
      add({ ...cleanRow("beds", fx.base, fx.head, "rev-9"), ref_identity: identity });
    },
  ],
  "a plan over a --forge-state range": [[...stated, "--plan-ref", "other"], approve],
  "a repository move in the assets": [
    preflight,
    () => {
      approve();
      const moves = "risk: false\n    repo_transfers: {github.com/org/old: github.com/org/demo}";
      writeFileSync(fx.assets, ASSETS.replace("risk: false", moves));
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
const LATE: Record<string, [answer: () => void, cause: string]> = {
  "a check name outside this Unicode version": [
    () => serve({ checks: [{ name: "\u{1fadf}", status: "mystery" }] }),
    "Python's Unicode version decides whether this text is printable",
  ],
  "an answer nested too deep": [
    () => writeFileSync(live, `{"x": ${"[".repeat(3000)}${"]".repeat(3000)}}`),
    "JSON nests too deep to decide Python's RecursionError",
  ],
  "a number JavaScript cannot hold": [
    () => writeFileSync(live, `${JSON.stringify(range()).slice(0, -1)}, "checks": [${HUGE}]}`),
    "the core's range holds ints as JS numbers",
  ],
};
/** The command that a stopped call names, run as a shell would. */
const followed = (stdout: string) => {
  const command = stdout.split(", then run ")[1]?.split("; cause: ")[0] ?? "";
  const done = spawnSync("sh", ["-c", command], {
    cwd: fx.repo,
    env: { ...env, PATH: `${bin}:${fx.env.PATH}` },
    encoding: "utf8",
  });
  return { status: done.status, stdout: done.stdout, stderr: done.stderr };
};
for (const [label, [answer, cause]] of Object.entries(LATE)) {
  void test(`${label}: the forge is asked once, and the answer names cause and command`, () => {
    approve();
    answer();
    const args = keyed(preflight);
    const held = handing(() => call(false, args, BIN));
    const line = shellLine(["orch.py", ...preflight, "--idempotency-key", "k-retry"]);
    const stopped = (prefix: string) =>
      `action: inspect ${REF} on the forge, then run ${prefix}${line}; cause: the engine stopped after it reserved key k (${cause})\n`;
    assert.deepEqual(held, { status: 1, stdout: stopped("AO_ENGINE=python "), stderr: "" });
    assert.deepEqual(operations(), ["read"]);
    assert.deepEqual(Object.keys(receipt()), ["fingerprint", "ledger"]);
    // The key stays reserved on both engines, and neither asks the forge again.
    const again = call(true, args);
    assert.ok(again.stdout.startsWith("action: inspect the interrupted mutation"), again.stdout);
    assert.deepEqual(call(false, args), again);
    assert.deepEqual(operations(), ["read"]);
    // The command that it names gives Python's own answer.
    const next = followed(held.stdout);
    rmSync(join(state, "ledger.jsonl.ci-advisories.json"), { force: true });
    assert.deepEqual(next, call(true, [...preflight, "--idempotency-key", "other"]));
    rmSync(store, { recursive: true });
    const alone = call(false, args, { AO_ALLOW_PYTHON: "0" });
    assert.deepEqual(alone, { status: 1, stdout: stopped(""), stderr: "" });
  });
  void test(`${label}: the check of a stored success still goes to Python`, () => {
    approve();
    serve({});
    const args = keyed(preflight);
    assert.equal(call(true, args).status, 0);
    const kept = JSON.stringify(receipt());
    answer();
    const handed = handing(() => call(false, args, BIN));
    assert.deepEqual(operations(), ["read", "read", "read"]);
    assert.deepEqual(handed, call(true, args));
    assert.equal(JSON.stringify(receipt()), kept);
  });
}

void test("the command for a key of 128 characters names one that a key may have", () => {
  approve();
  writeFileSync(live, `{"x": ${"[".repeat(3000)}${"]".repeat(3000)}}`);
  const held = call(false, [...preflight, "--idempotency-key", "k".repeat(128)]);
  const command = shellLine(["--idempotency-key", "k".repeat(122) + "-retry"]);
  assert.ok(held.stdout.includes(` ${command}; cause: `), held.stdout);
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
  const reported = "preferences:\n  landing: {github_check_evidence: true}";
  for (const [args, preferences] of [
    [preflight, "preferences:"],
    [github, "preferences:"],
    // The report on GitHub's checks asks once more.
    [github, reported],
  ] as const) {
    const seen = [true, false].map((engine) => {
      rmSync(state, { recursive: true, force: true });
      rmSync(join(fx.dir, "calls"), { force: true });
      mkdirSync(state);
      writeFileSync(join(state, "ledger.jsonl"), "");
      writeFileSync(fx.assets, ASSETS.replace("preferences:", preferences));
      approve();
      const first = call(engine, keyed(args), BIN);
      assert.equal(first.status, 0, first.stdout + first.stderr);
      assert.equal(first.stdout.includes("GitHub CI for"), preferences === reported);
      const [files, asked] = [tree(), operations()];
      assert.deepEqual(call(!engine, keyed(args), BIN), first);
      return { first, files, asked, ran: operations() };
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
