import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, beforeEach, test } from "node:test";
import { fileURLToPath } from "node:url";

import {
  cleanRow,
  git,
  makeRepoFixture,
} from "../commands/landing/node-compositor-fixture.test.ts";
import { gateCall } from "./keyed-gates.ts";
import { markWrite } from "./wrote.ts";

// Keyed gate calls on Node and on Python (#618 B2c): one receipt, and a stored success that stands
// only while the gate still passes. Node's own Python child exits 97, so a deferral is never taken
// for an engine answer.
const DEFERRED = { status: 97, stdout: "", stderr: "" };
const cli = fileURLToPath(new URL("../cli.ts", import.meta.url));
const bridge = fileURLToPath(new URL("../../bridge.py", import.meta.url));
const REF = "github.com/org/demo#15";

const fx = makeRepoFixture("## Orchestration\n- Repo-name: demo\n- Merge-queue: on\n");
after(() => rmSync(fx.dir, { recursive: true, force: true }));
const state = join(fx.dir, "state");
const ledger = join(state, "ledger.jsonl");
const store = join(state, ".idempotency");
const live = join(fx.dir, "live.json");
const calls = join(fx.dir, "calls");
const adapter = join(fx.dir, "adapter");
const stub = join(fx.dir, "stub");
mkdirSync(stub);
writeFileSync(join(stub, "python3"), "#!/bin/sh\nexit 97\n", { mode: 0o755 });
writeFileSync(join(stub, "gh"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
// Answers the range in `live.json`, or a queued effect, and notes every operation.
writeFileSync(
  adapter,
  `#!/bin/sh\nread -r req\nop=$(printf %s "$req" | sed 's/.*"operation": *"\\([a-z]*\\)".*/\\1/')\n` +
    `echo "$op" >> '${calls}'\nif [ "$op" = read ]; then cat '${live}'; else echo '{"status":"pending"}'; fi\n`,
  { mode: 0o755 },
);

const ASSETS = `preferences:
  review:
    cross_family_high_risk: false
providers:
  - {id: claude, plan: Fixture, policy: normal, status: ok, resets: weekly}
  - {id: codex, plan: Fixture, policy: spend-first, status: ok}
`;
const range = (head = fx.head) => ({
  repo: "github.com/org/demo",
  target: REF,
  base: fx.base,
  base_ref: "main",
  head,
  draft: false,
  merge_queue: true,
});
beforeEach(() => {
  rmSync(state, { recursive: true, force: true });
  mkdirSync(state);
  writeFileSync(fx.assets, ASSETS);
  writeFileSync(ledger, "");
  writeFileSync(live, JSON.stringify(range()));
  rmSync(calls, { force: true });
  git(fx.repo, ["checkout", "-q", "-B", "feat", fx.head]);
});

const env: Record<string, string> = {
  ...fx.env,
  AGENT_ORCHESTRATION_ASSETS: fx.assets,
  T3CODE_THREAD_ID: "t-1",
  LANG: "C.UTF-8",
};
type Answer = { status: number | null; stdout: string; stderr: string };
function call(
  python: boolean,
  args: readonly string[],
  extra: Record<string, string> = {},
): Answer {
  const vars = { ...env, ...extra, PATH: `${python ? "" : `${stub}:`}${fx.env.PATH}` };
  const done = spawnSync(
    python ? "python3" : process.execPath,
    python ? ["-IB", bridge, "--cli", ...args] : [cli, ...args],
    {
      cwd: fx.repo,
      env: { ...vars, AO_ENGINE: extra.AO_ENGINE ?? (python ? "python" : "ts") },
      encoding: "utf8",
      timeout: 60000,
    },
  );
  assert.ifError(done.error);
  return { status: done.status, stdout: done.stdout, stderr: done.stderr };
}
const keyed = (args: readonly string[]) => [...args, "--idempotency-key", "k"];
const rows = () =>
  readFileSync(ledger, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
const add = (row: Record<string, unknown>) =>
  writeFileSync(ledger, JSON.stringify(row) + "\n", { flag: "a" });
type Receipt = { streams?: string[]; files?: { path: string }[]; forge_range?: unknown };
const receipts = () =>
  existsSync(store) ? readdirSync(store).filter((name) => name.endsWith(".json")) : [];
const receipt = () => JSON.parse(readFileSync(join(store, receipts()[0] ?? ""), "utf8")) as Receipt;
const operations = () =>
  existsSync(calls) ? readFileSync(calls, "utf8").split("\n").filter(Boolean) : [];

const OFFERS = ["--available", "claude:claude-opus-5-5,codex:gpt-6-2-sol"];
const LEVEL = ["--complexity", "standard", "--risk", "low"];
const pick = [
  "select",
  ...OFFERS,
  "--role",
  "implementer",
  ...LEVEL,
  "--ref",
  "beds",
  "--run-id",
  "auto",
];
const reviewer = [
  "select",
  ...OFFERS,
  "--role",
  "reviewer",
  ...LEVEL,
  "--implementer",
  "gpt-6-2-sol",
  "--ref",
  "beds",
  "--run-id",
  "auto",
];
const bound = ["dispatch-check", "--ref", "beds", "--expected", "codex:gpt-6-2-sol@low,default"];
const pass = ["review-round", "--self", "--ref", "beds", "--run-id", "pass-1"];
const manual = ["land-check", "--ref", REF, "--risk", "low", "--repo-dir", fx.repo];
const adapted = [...manual, "--target", REF, "--adapter", adapter];
const round = (id: string, extra = {}) => ({
  ...cleanRow("beds", fx.base, fx.head, id),
  result: "findings",
  finding_counts: { regression: 1 },
  ref_identity: { version: 1, kind: "local", namespace: "demo", local_id: "beds" },
  ...extra,
});
const approve = () =>
  add({
    ...cleanRow(REF, fx.base, fx.head, "rev-15"),
    ref_identity: {
      version: 1,
      kind: "pr",
      authority: "github.com",
      repo_path: "org/demo",
      item_id: "15",
      proof: { fetch: "github.com/org/demo" },
    },
  });

function both(args: readonly string[], python: boolean, effect: () => number): Answer {
  const first = call(python, args);
  assert.notDeepEqual(first, DEFERRED);
  const done = effect();
  const seen = JSON.stringify(receipt());
  assert.deepEqual(call(!python, args), first);
  assert.deepEqual(call(python, args), first);
  assert.equal(effect(), done);
  assert.equal(JSON.stringify(receipt()), seen);
  return first;
}
const selectionOf = (stdout: string) => stdout.split("--selection ")[1]?.split(" ")[0] ?? "";
const written = () => rows().length;
/** A dispatch bound to a selection Python has just recorded. */
function selected(): string[] {
  const selection = selectionOf(call(true, pick).stdout);
  const row = rows().find(({ event }) => event === "select-receipt");
  const [provider = "", model = "", effort = ""] = String(row?.rung).replace("@", ":").split(":");
  const args = ["dispatch-check", "--ref", "beds", "--selection", selection];
  args.push("--provider", provider, "--model", model, "--effort", effort);
  return [...args, "--service-tier", String(row?.service_tier), "--worker-run", "w-1"];
}

for (const python of [true, false]) {
  const from = python ? "Python" : "Node";
  for (const [label, args] of Object.entries({
    "select implementer": pick,
    "select reviewer": reviewer,
    "review-round": pass,
  }))
    void test(`${label}: the other engine replays ${from}'s stored success`, () => {
      assert.equal(both(keyed(args), python, written).status, 0);
      assert.ok(written() > 0);
      assert.deepEqual(receipt().streams, [ledger]);
    });

  void test(`dispatch-check: the other engine replays ${from}'s bound dispatch`, () => {
    const args = selected();
    assert.equal(both(keyed(args), python, written).status, 0);
    const other = args.map((arg) => (arg === "w-1" ? "w-2" : arg));
    const conflict = call(true, keyed(other));
    assert.ok(conflict.stdout.startsWith("action: reuse the original command"));
    assert.deepEqual(call(false, keyed(other)), conflict);
  });

  void test(`a refusal ${from} stored is replayed with one new-key hint`, () => {
    const refused = both(keyed(["review-round", "--ref", "beds"]), python, written);
    assert.equal(refused.status, 1);
    assert.equal(refused.stdout.split("use a new --idempotency-key").length, 2);
  });

  void test(`land-check: ${from}'s manual decision is checked again on replay`, () => {
    approve();
    const args = keyed([...manual, "--base", fx.base, "--head", fx.head]);
    assert.equal(both(args, python, written).status, 0);
    add({
      ...cleanRow(REF, fx.base, fx.head, "rev-16"),
      result: "findings",
      ts: "2026-12-26T10:00:00Z",
    });
    const held = call(true, args);
    assert.equal(held.status, 3);
    assert.deepEqual(call(false, args), held);
  });
}

const SPENT: Record<string, () => void> = {
  "a spent budget": () => {
    for (const id of ["r-1", "r-2", "r-3"])
      add(round(id, { head: git(fx.repo, ["rev-parse", "HEAD"]) }));
  },
  "a cap decision": () =>
    add({
      ...round("cap-1"),
      event: "review-cap",
      decision: "close-and-redesign",
      ts: "2026-12-26T10:00:00Z",
    }),
};
for (const [label, spend] of Object.entries(SPENT))
  void test(`${label} leaves a stored dispatch to Python, which holds it`, () => {
    const args = keyed(pick);
    assert.equal(call(false, args).status, 0);
    spend();
    const before = readFileSync(ledger, "utf8");
    assert.deepEqual(call(false, args), DEFERRED);
    const held = call(true, args);
    assert.equal(held.status, 3, held.stdout);
    assert.equal(readFileSync(ledger, "utf8"), before);
  });

const local = { version: 1, kind: "local", namespace: "demo", local_id: "beds" };
/** What a ledger may say after the first run, and whether Node may answer the replay itself. */
const LATER: Record<string, { row?: Record<string, unknown>; text?: string; node?: boolean }> = {
  "one round": { row: round("r-1"), node: true },
  "another item": {
    row: round("r-1", { ref: "hives", ref_identity: { ...local, local_id: "hives" } }),
    node: true,
  },
  "another project": {
    row: round("r-1", { repo: "other", ref_identity: { ...local, namespace: "other" } }),
  },
  "an unidentified project": { row: round("r-1", { repo: "other", ref_identity: undefined }) },
  "a final decision": { row: round("c-1", { event: "review-cap", decision: "final-review" }) },
  "a versioned cap": {
    row: round("c-1", { event: "review-cap", decision: "final-review", cap_v1: { x: 1 } }),
  },
  "a disputed author": { row: round("r-1", { disputed_authorship: true }) },
  "an amendment": { row: round("r-1", { amends: "0" }) },
  "a spent budget under a label of another case": {
    text: ["r-1", "r-2", "r-3", "r-4"]
      .map(
        (id) =>
          JSON.stringify(round(id, { ref: "Beds", ref_identity: { ...local, local_id: "Beds" } })) +
          "\n",
      )
      .join(""),
    node: true,
  },
  "a repeated run": { text: (JSON.stringify(round("r-1")) + "\n").repeat(2) },
  "a malformed line": { text: "{\n" },
};
void test("no replay stands on Node where Python holds it", () => {
  for (const args of [keyed(pick), keyed(pass)]) {
    rmSync(store, { recursive: true, force: true });
    writeFileSync(ledger, "");
    const first = call(true, args);
    assert.equal(first.status, 0);
    const before = readFileSync(ledger, "utf8");
    for (const [label, { row, text, node }] of Object.entries(LATER)) {
      writeFileSync(ledger, before + (text ?? JSON.stringify(row) + "\n"));
      // A deferral leaves the answer to Python, so only Node's own answers need the oracle.
      if (node === true) assert.deepEqual(call(true, args), first, label);
      assert.deepEqual(call(false, args), node === true ? first : DEFERRED, `${args[0]}: ${label}`);
    }
  }
});

void test("a bound dispatch does not stand on Node once another project records its reference", () => {
  const args = keyed(selected());
  const first = call(false, args);
  assert.equal(first.status, 0, first.stdout + first.stderr);
  add(round("r-1"));
  assert.deepEqual(call(false, args), first);
  // A run of its own: a repeated run would defer before admission is asked.
  add(round("r-2", { repo: "other", ref_identity: { ...local, namespace: "other" } }));
  const held = call(true, args);
  assert.equal(held.status, 3, held.stdout);
  assert.deepEqual(call(false, args), DEFERRED);
});

void test("a write while a stored success is checked aborts before it lands", () => {
  approve();
  const late = join(state, "late.txt");
  const stored = { status: 0, stdout: "stored\n", stderr: "" };
  for (const [command = "", ...argv] of Object.values(FOUR)) {
    let writes = false;
    const caller = {
      cwd: fx.repo,
      get env() {
        if (writes) {
          markWrite(late);
          writeFileSync(late, "late");
        }
        return env;
      },
    };
    const gate = gateCall(command, argv, caller, () => assert.fail("a replay runs nothing"));
    assert.ok(gate !== undefined, command);
    assert.deepEqual(gate.revalidate(stored, undefined), stored, command);
    writes = true;
    const message = "a stored result is checked without writing";
    assert.throws(() => gate.revalidate(stored, undefined), { message }, command);
    assert.equal(existsSync(late), false, command);
  }
});

void test("a review-round replay stands below the cap and defers on a cap decision", () => {
  const args = keyed(pass);
  const first = call(false, args);
  add(round("r-1"));
  assert.deepEqual(call(false, args), first);
  assert.deepEqual(call(true, args), first);
  SPENT["a cap decision"]?.();
  assert.deepEqual(call(false, args), DEFERRED);
});

void test("a stale or missing selection receipt leaves the dispatch replay to Python", () => {
  assert.equal(call(true, keyed(bound)).status, 0);
  const lost = keyed([
    "dispatch-check",
    "--ref",
    "beds",
    "--selection",
    "gone",
    "--worker-run",
    "w",
  ]).with(-1, "k2");
  const refused = call(true, lost);
  assert.equal(refused.status, 1);
  assert.deepEqual(call(false, lost), refused);
});

void test("land-check: a settled effect stands only for its recorded forge range", () => {
  approve();
  const pr = join(state, "pr.json");
  assert.equal(call(true, [...adapted, "--write-receipt", pr]).status, 0);
  const args = keyed([...adapted, "--receipt", pr, "--operation", "queue"]);
  assert.deepEqual(call(false, args), DEFERRED);
  assert.deepEqual(receipts(), []);
  const first = call(true, args);
  assert.equal(first.status, 0, first.stdout);
  assert.ok(receipt().forge_range !== undefined);
  const effects = () => operations().filter((op) => op !== "read").length;
  const done = effects();
  assert.deepEqual(call(false, args), first);
  writeFileSync(live, JSON.stringify(range(fx.base)));
  const held = call(true, args);
  assert.equal(held.status, 3);
  assert.ok(held.stdout.includes("forge range changed since the recorded operation"), held.stdout);
  assert.deepEqual(call(false, args), held);
  writeFileSync(live, "{}");
  assert.deepEqual(call(false, args), call(true, args));
  assert.equal(effects(), done);
});

void test("land-check: an adapter preflight replays only over its approved range", () => {
  approve();
  const args = keyed([...adapted, "--write-receipt", join(state, "pr.json")]);
  assert.deepEqual(call(false, args), DEFERRED);
  const first = call(true, args);
  assert.equal(first.status, 0, first.stdout);
  assert.deepEqual(call(false, args), first);
  writeFileSync(live, JSON.stringify(range(fx.base)));
  const held = call(true, args);
  assert.notEqual(held.status, 0);
  assert.deepEqual(call(false, args), held);
});

void test("land-check: a held first run completes its receipt with the gate index", () => {
  const args = keyed([...manual, "--base", fx.base, "--head", fx.head]);
  const first = call(false, args);
  assert.equal(first.status, 3, first.stdout + first.stderr);
  const { streams, files } = receipt();
  rmSync(state, { recursive: true });
  mkdirSync(state);
  writeFileSync(fx.assets, ASSETS);
  writeFileSync(ledger, "");
  assert.deepEqual(call(true, args), first);
  const cached = (path: string) => path.endsWith("-cache.json");
  assert.deepEqual(streams, receipt().streams);
  assert.deepEqual(
    files,
    receipt().files?.filter(({ path }) => !cached(path)),
  );
});

void test("a dispatch on a fresh host records the host-id it creates", () => {
  const xdg = join(state, "xdg");
  const files = [true, false].map((python) => {
    for (const dir of [xdg, store]) rmSync(dir, { recursive: true, force: true });
    assert.equal(call(python, keyed(pick), { XDG_STATE_HOME: xdg, AO_HOST_ID: "" }).status, 0);
    return receipt().files?.filter(({ path }) => !path.endsWith("-cache.json"));
  });
  const path = join(xdg, "agent-orchestration", "host-id");
  assert.deepEqual(files[0], [{ path, transient: false }]);
  assert.deepEqual(files[1], files[0]);
});

void test("an override leaves a keyed gate and its stored success to Python", () => {
  for (const [args, value] of [
    [pick, "python"],
    [pick, "typo"],
    [pass, "python"],
  ] as const) {
    rmSync(store, { recursive: true, force: true });
    const runtime = `runtime: {slice_overrides: {${args[0]}: ${value}}}`;
    writeFileSync(fx.assets, ASSETS.replace("preferences:", `preferences:\n  ${runtime}`));
    assert.deepEqual(call(false, keyed(args)), DEFERRED);
    assert.equal(existsSync(store), false);
    assert.equal(written(), 0);
  }
  writeFileSync(fx.assets, ASSETS);
  assert.equal(call(false, keyed(pick)).status, 0);
  const runtime = "runtime: {slice_overrides: {select: python}}";
  writeFileSync(fx.assets, ASSETS.replace("preferences:", `preferences:\n  ${runtime}`));
  assert.deepEqual(call(false, keyed(pick)), DEFERRED);
});

void test("forms the engine cannot fingerprint or own write no receipt", () => {
  const cases: [readonly string[], Record<string, string>?][] = [
    [pick, { AO_ENGINE: "hybrid" }],
    [pick, { AO_ENGINE: "python" }],
    [[...pick, "--role", "reviewer"]],
  ];
  for (const [args, extra] of cases) {
    const reply = call(false, keyed(args), extra);
    assert.equal(reply.status, 97, args.join(" ") + reply.stdout);
  }
  const offers = join(state, "offers.txt");
  writeFileSync(offers, `${OFFERS[1]}\n`);
  const file = keyed(pick.with(2, `@${offers}`));
  assert.equal(call(false, file, { T3CODE_THREAD_ID: "", CLAUDECODE: "1" }).status, 97);
  assert.deepEqual(receipts(), []);
});

const url = (suffix = "", login = "") => [
  "review-round",
  "--self",
  "--ref",
  `https://${login}github.com/org/demo/pull/15${suffix}`,
  "--run-id",
  "pass-1",
];
/** Python cleans these before it fingerprints the call, and says so on stderr. */
const UNCLEAN = {
  "a query": url("?w=1"),
  "a fragment": url("#discussion_r1"),
  credentials: url("", "user:secret@"),
};
for (const [label, args] of Object.entries(UNCLEAN))
  void test(`a review-round --ref URL with ${label} is Python's, first run and replay`, () => {
    assert.deepEqual(call(false, keyed(args)), DEFERRED);
    assert.deepEqual([receipts(), written()], [[], 0]);
    const first = call(true, keyed(args));
    assert.equal(first.status, 0, first.stdout + first.stderr);
    assert.ok(first.stderr.includes("advisory: removed URL credentials"), first.stderr);
    const seen = JSON.stringify(receipt());
    assert.deepEqual(call(false, keyed(args)), DEFERRED);
    assert.deepEqual(call(true, keyed(args)), first);
    assert.equal(JSON.stringify(receipt()), seen);
  });

for (const python of [true, false])
  void test(`a plain review-round URL ${python ? "Python" : "Node"} recorded has one fingerprint`, () => {
    const first = both(keyed(url()), python, written);
    assert.equal(first.status, 0, first.stdout + first.stderr);
    // Python cleans the other spelling to the same reference, so one key covers both.
    const spelled = call(true, keyed(url("?w=1")));
    assert.deepEqual([spelled.status, spelled.stdout], [0, first.stdout]);
    assert.deepEqual(call(false, keyed(url("?w=1"))), DEFERRED);
  });

const checked = [...manual, "--base", fx.base, "--head", fx.head];
const FOUR = { select: pick, "dispatch-check": bound, "review-round": pass, "land-check": checked };
const withKeys = (args: readonly string[], ...keys: string[]) => [
  ...args,
  ...keys.flatMap((key) => ["--idempotency-key", key]),
];
for (const [label, args] of Object.entries(FOUR))
  void test(`${label}: a repeated --idempotency-key is Python's, which reads the last`, () => {
    approve();
    const first = call(true, withKeys(args, "k1"));
    assert.equal(first.status, 0, first.stdout + first.stderr);
    const forms = [
      withKeys(args, "k1", "k2"),
      withKeys(args, "k2", "k1"),
      withKeys([...args, "--idempotency-key=k1"], "k2"),
      [...withKeys(args, "k1"), "--idempotency-key=k2"],
    ];
    const before = readFileSync(ledger, "utf8");
    for (const form of forms) assert.deepEqual(call(false, form), DEFERRED, form.join(" "));
    assert.deepEqual([receipts().length, readFileSync(ledger, "utf8")], [1, before]);
    // The last key is new here, so Python runs the command again and does not call it a conflict.
    assert.equal(call(true, forms[0] ?? []).status, 0);
    assert.equal(receipts().length, 2);
    assert.deepEqual(call(true, forms[1] ?? []), first);
  });

void test("the key is not part of a gate's fingerprint", () => {
  const caller = { cwd: fx.repo, env };
  const never = () => assert.fail("only the arguments are read");
  for (const [command = "", ...argv] of Object.values(FOUR)) {
    const plain = gateCall(command, argv, caller, never)?.ns;
    assert.equal(plain?.ref, command === "land-check" ? REF : "beds");
    assert.deepEqual(gateCall(command, withKeys(argv, "k1"), caller, never)?.ns, plain);
  }
});

/** A boolean flag just before the key, for each gate. */
const FLAGS: Record<string, readonly string[]> = {
  "select --ui": [...pick, "--ui"],
  "dispatch-check --resumed": [...bound, "--resumed"],
  "review-round --self": ["review-round", "--ref", "beds", "--run-id", "pass-1", "--self"],
  "land-check --wait-checks": [...checked, "--wait-checks"],
  "land-check --status": [...manual, "--receipt", "pr.json", "--status"],
  "land-check --queue-confirmation": [
    ...manual,
    "--queue-confirmation",
    "pending",
    "--wait-checks",
  ],
};
for (const [label, args] of Object.entries(FLAGS))
  void test(`${label} before the key neither hides a conflict nor skips the receipt`, () => {
    assert.deepEqual(call(false, keyed(args)), DEFERRED);
    assert.deepEqual([receipts(), written()], [[], 0]);
    const stored = call(true, keyed(["review-round", "--ref", "beds"]));
    assert.equal(stored.status, 1);
    const conflict = call(true, keyed(args));
    assert.equal(conflict.status, 1);
    assert.ok(conflict.stdout.startsWith("action: reuse the original command"), conflict.stdout);
    assert.deepEqual(call(false, keyed(args)), DEFERRED);
    // With the key first, Node reads the same receipt and gives Python's answer.
    const leading = [args[0] ?? "", "--idempotency-key", "k", ...args.slice(1)];
    assert.deepEqual(call(false, leading), conflict);
  });

void test("land-check --status over a queued pull cannot answer past a key conflict", () => {
  approve();
  const pr = join(state, "pr.json");
  assert.equal(call(true, [...adapted, "--write-receipt", pr]).status, 0);
  const queue = [...adapted, "--receipt", pr, "--operation", "queue"];
  assert.equal(call(true, keyed(queue)).status, 0);
  const args = ["land-check", "--ref", REF, "--risk", "low", "--target", REF, "--adapter", adapter];
  args.push("--receipt", pr, "--status");
  const plain = call(false, args);
  assert.equal(plain.status, 0, plain.stdout + plain.stderr);
  assert.deepEqual(plain, call(true, args));
  assert.deepEqual(call(false, keyed(args)), DEFERRED);
  const conflict = call(true, keyed(args));
  assert.equal(conflict.status, 1);
  assert.ok(conflict.stdout.startsWith("action: reuse the original command"), conflict.stdout);
});

void test("land-check answers --status and --queue-confirmation as before without a key", () => {
  for (const name of ["land-check --status", "land-check --queue-confirmation"]) {
    const args = FLAGS[name] ?? [];
    const plain = call(false, args);
    assert.notDeepEqual(plain, DEFERRED, name);
    assert.deepEqual(plain, call(true, args), name);
    assert.equal(plain.stdout.includes("--idempotency-key"), false);
    // An empty key is still a key, which Python refuses.
    assert.deepEqual(call(false, [...args, "--idempotency-key="]), DEFERRED, name);
    const leading = [args[0] ?? "", "--idempotency-key", "k", ...args.slice(1)];
    if (args.includes("--status")) assert.deepEqual(call(false, leading), DEFERRED);
    else assert.deepEqual(both(leading, false, written), call(true, leading));
    rmSync(store, { recursive: true, force: true });
  }
});
