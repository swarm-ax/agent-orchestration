// The four `prod-check` holds against literal results of `orch_gate_policy.prod_check_cmd` (#2876).
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { afterEach, mock } from "node:test";

import { PROCESS_HANG_TIMEOUT_MS } from "../../tooling/process-timeout.fixture.ts";
import { tryLockDb } from "../commands/shared/lock-db.ts";
import { pythonRegex } from "../parity/regex.ts";
import { dispatchSliceC } from "./slice-c.ts";
import { resetWrite } from "./wrote.ts";

process.env.TZ = "UTC";
const NOW = "2026-12-25T12:00:00+00:00";
const ITEM = "item-36d66b596b932c8760a1e6d3";
const WARN =
  "note: gate telemetry could not be recorded; restore the local ledger and gate index\n";
const PROD = "- Prod: host-a\n";
const ASK = PROD + "- Prod-changes: ask\n";
const UNTIL = "2026-12-25T10:00:00.123-03:00";
const window = ["--plan-exception", "--observation-until", UNTIL];
const PENDING = "action: wait for the carrying PR to land or record an explicit plan exception\n";
const OBSERVE =
  "action: observe until 2026-12-25T10:00:00-03:00 or ask the owner to shorten the window\n";
const APPROVE = "action: ask the owner to authorize the production change\n";
const REPAIR =
  "action: repair repo policy with orch.py policy --check --repo-dir ROOT before classifying this target\n";
const PASS = "action: delegate with production scope, rollback, and required evidence\n";
const REMOTE = "remote: upstream (source: --remote)\n";
const FETCH =
  "action: run git fetch upstream, then rerun with --revision set to the commit that landed on the default branch\n";

const inputs = {
  pending: "7496bccd177318cc9b57515427a00cd6017fe959083677594ea48ead1ddb4bdd",
  twoHosts: "03a97256895725e372e1d68187e1c9fe1629e1264400c02d6b09656f0e2758cb",
  window: "13b497e30e60c3d0a9c1429b7ae125a1ac614b4cbefae332734923cb521a1c6b",
  windowIncident: "ddbc7e504b15b4cde51e9a752e4ef0b1bf4d28f65bd5f5be7214559d399cae7c",
  windowMicrosecond: "12f998b219a9c6f4877f9d6424061e8d62f6b1be197711bb016ecb35c779adb2",
  windowOffset: "d0650bf877d700e73dd094c368b143f8e193dfa51e8ffa26c94459aaa2d5b57d",
  ask: "492ab2536eb596310410fae55e09ab8d5e5464ed2a1193d188dab1109b3fa206",
  askIncident: "e3551f28bd71649f9d7a130d5e57e071283afdc645a66caa86bafe8b9e88be9f",
  askWindowAllowed: "be4d2fe239ac6332ff241364b10a8ebb5ce79b87f119978013b6ccf4b78850e2",
  landedWindow: "8b7c0de70a9ac2e0734215e41665965bdbb7953f7960a0a970552e25054193fb",
  landedAsk: "3a7e060751c17ee089c6843d3a70a736bcc6da89b754457191e20c27f96dc252",
};

const randomKey = pythonRegex(String.raw`("idempotency_key":")[0-9a-f]{32}"`, "g");
const version = pythonRegex(String.raw`("skill_version":")[^"]+"`, "g");
const roots: string[] = [];
afterEach(() => {
  mock.restoreAll();
  resetWrite();
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

const read = (path: string) => (fs.existsSync(path) ? fs.readFileSync(path, "utf8") : null);
const row = (reason: string, repo = "demo") =>
  `{"event":"gate","gate":"prod-check","ref":"${repo}/${ITEM}","reason":"${reason}","ts":"${NOW}",` +
  `"component":"skill:agent-orchestration","host_id":"test-host","idempotency_key":"K","skill_version":"V"}\n`;
const entry = (reason: string, digest: string | null, grants = "{}", repo = "demo") =>
  `{"prod-check:${repo}/${ITEM}":{"gate":"prod-check","ref":"${repo}/${ITEM}","reason":"${reason}",` +
  `"inputs":${JSON.stringify(digest)},"grants":${grants},"retry_after":null,"followups":[]}}\n`;

function fixture(policy = PROD) {
  const root = fs.mkdtempSync(join(fs.realpathSync(tmpdir()), "prod-holds-"));
  roots.push(root);
  const ledger = join(root, "ledger.jsonl");
  const assetsPath = join(root, "assets.yaml");
  const env = {
    HOME: root,
    PATH: process.env.PATH,
    AGENT_ORCHESTRATION_ASSETS: assetsPath,
    AO_HOST_ID: "test-host",
    TZ: "UTC",
  };
  const route = {
    assets: { preferences: { runtime: { engine: "ts" } } },
    env,
    nativeAvailable: true,
    nodeAvailable: true,
  };
  const setPolicy = (text: string) =>
    fs.writeFileSync(join(root, "AGENTS.md"), "## Orchestration\n- Repo-name: demo\n" + text);
  setPolicy(policy);
  return {
    root,
    ledger,
    env,
    assetsPath,
    index: ledger + ".gates.json",
    indexLock: ledger + ".gates.json.lock.sqlite",
    writerLock: ledger + ".write.lock.sqlite",
    setPolicy,
    run: (...flags: string[]) => {
      const args = ["--target", "host-a", "--now", NOW, ...flags];
      const result = dispatchSliceC("prod-check", args, { cwd: root, assetsPath, route });
      if (result.status === "defer") return result.reason;
      assert.equal(result.stderr, "");
      return [result.exitCode, result.stdout.replace(root, "ROOT")];
    },
    rows: () => read(ledger)?.replaceAll(randomKey, '$1K"').replaceAll(version, '$1V"') ?? null,
  };
}

type Step = {
  policy?: string;
  flags?: string[];
  out: [number, string];
  /** The new ledger row's reason; none for a repeated decision. */
  row?: string;
  index: string | null;
};
const flows: Record<string, Step[]> = {
  "pending-land": [
    { out: [3, PENDING], row: "pending-land", index: entry("pending-land", inputs.pending) },
    { out: [3, PENDING], index: entry("pending-land", inputs.pending) },
    {
      flags: ["--window-approved"],
      out: [3, PENDING],
      index: entry("pending-land", inputs.pending, '{"override":true}'),
    },
    {
      policy: "- Prod: host-a; host-b\n",
      out: [3, PENDING],
      row: "pending-land",
      index: entry("pending-land", inputs.twoHosts),
    },
    { flags: ["--plan-exception"], out: [0, PASS], row: "resolved-exception", index: null },
    { out: [3, PENDING], row: "pending-land", index: entry("pending-land", inputs.twoHosts) },
    { flags: ["--active-incident", "I-1"], out: [0, PASS], row: "resolved-changed", index: null },
  ],
  "observation-window": [
    {
      flags: window,
      out: [3, OBSERVE],
      row: "observation-window",
      index: entry("observation-window", inputs.window, '{"exception":true}'),
    },
    {
      flags: window,
      out: [3, OBSERVE],
      index: entry("observation-window", inputs.window, '{"exception":true}'),
    },
    {
      flags: [...window, "--active-incident", "INC-1"],
      out: [3, OBSERVE],
      row: "observation-window",
      index: entry("observation-window", inputs.windowIncident, '{"exception":true}'),
    },
    {
      flags: [...window, "--window-approved"],
      out: [0, PASS],
      row: "resolved-override",
      index: null,
    },
    { flags: ["--plan-exception", "--observation-until", NOW], out: [0, PASS], index: null },
    {
      flags: ["--plan-exception", "--observation-until", "2026-12-25T12:00:00.000001+00:00"],
      out: [3, OBSERVE.replace("10:00:00-03:00", "12:00:00+00:00")],
      row: "observation-window",
      index: entry("observation-window", inputs.windowMicrosecond, '{"exception":true}'),
    },
    {
      flags: ["--plan-exception", "--observation-until", "2026-12-25T17:30:01+05:30"],
      out: [3, OBSERVE.replace("10:00:00-03:00", "17:30:01+05:30")],
      row: "observation-window",
      index: entry("observation-window", inputs.windowOffset, '{"exception":true}'),
    },
  ],
  "prod-approval": [
    {
      policy: ASK,
      flags: ["--plan-exception"],
      out: [3, APPROVE],
      row: "prod-approval",
      index: entry("prod-approval", inputs.ask, '{"exception":true}'),
    },
    {
      flags: ["--plan-exception"],
      out: [3, APPROVE],
      index: entry("prod-approval", inputs.ask, '{"exception":true}'),
    },
    {
      flags: ["--plan-exception", "--active-incident", "INC-2"],
      out: [3, APPROVE],
      row: "prod-approval",
      index: entry("prod-approval", inputs.askIncident, '{"exception":true}'),
    },
    {
      flags: ["--plan-exception", "--change-approved"],
      out: [0, PASS],
      row: "resolved-override",
      index: null,
    },
  ],
  "prod-policy": [
    {
      policy: PROD + "- Prod: repeated\n",
      out: [3, REPAIR],
      row: "prod-policy",
      index: entry("prod-policy", null),
    },
    { out: [3, REPAIR], index: entry("prod-policy", null) },
    {
      policy: PROD,
      out: [3, PENDING],
      row: "pending-land",
      index: entry("pending-land", inputs.pending),
    },
    {
      policy: "- Prod: host-b\n",
      out: [0, "action: apply the repository workflow for this target\n"],
      row: "resolved-changed",
      index: null,
    },
    {
      policy: PROD + "- Nonsense: 1\n",
      out: [3, REPAIR],
      row: "prod-policy",
      index: entry("prod-policy", null),
    },
    {
      policy: "- Prod: host-b\n",
      out: [0, "action: apply the repository workflow for this target\n"],
      row: "resolved-unclassified",
      index: null,
    },
  ],
};
for (const [name, steps] of Object.entries(flows))
  void test(`${name} records, repeats, changes and resolves`, () => {
    const at = fixture();
    let ledger = "";
    for (const step of steps) {
      if (step.policy !== undefined) at.setPolicy(step.policy);
      assert.deepEqual(at.run(...(step.flags ?? [])), step.out);
      if (step.row !== undefined) ledger += row(step.row);
      assert.equal(at.rows(), ledger);
      assert.equal(read(at.index), step.index);
    }
  });

void test("an allowed window still needs the owner's change approval", () => {
  const at = fixture(PROD + "- Prod-window-override: allow\n");
  fs.writeFileSync(at.assetsPath, "preferences:\n  prod_changes: ask\n");
  assert.deepEqual(at.run(...window), [3, APPROVE]);
  assert.equal(
    read(at.index),
    entry("prod-approval", inputs.askWindowAllowed, '{"exception":true}'),
  );
});

for (const [name, policy, repo] of [
  ["an unknown field", "- Repo-name: demo\n- Prod: host-a\n- Nonsense: 1\n", "demo"],
  ["a bad choice", "- Repo-name: demo\n- Prod: host-a\n- Prod-changes: maybe\n", "demo"],
  ["a nested bullet", "- Repo-name: demo\n- Prod: host-a\n  - host-b\n", "demo"],
  ["a repeated Repo-name", "- Repo-name: demo\n- Repo-name: other\n- Prod: host-a\n", "demo"],
  ["an invalid Repo-name", "- Repo-name: bad name\n- Prod: host-a\n", "checkout"],
] as const)
  void test(`prod-policy hold files ${name} under ${repo}`, () => {
    const at = fixture();
    const checkout = join(at.root, "checkout");
    fs.mkdirSync(checkout);
    fs.writeFileSync(join(checkout, "AGENTS.md"), "## Orchestration\n" + policy);
    const action = REPAIR.replace("ROOT", "ROOT/checkout");
    assert.deepEqual(at.run("--repo-dir", "checkout"), [3, action]);
    assert.equal(at.rows(), row("prod-policy", repo));
    assert.equal(read(at.index), entry("prod-policy", null, "{}", repo));
  });

function landedFixture(policy: string, ahead: boolean) {
  const at = fixture(policy);
  const git = (...args: string[]) => {
    const identity = ["-c", "user.name=Test", "-c", "user.email=test@example.invalid"];
    const options = {
      cwd: at.root,
      env: at.env,
      encoding: "utf8",
      timeout: PROCESS_HANG_TIMEOUT_MS,
    } as const;
    const result = spawnSync("git", [...identity, ...args], options);
    assert.equal(result.status, 0, result.stderr);
  };
  git("init", "-q", "-b", "main");
  git("commit", "--allow-empty", "-qm", "Base");
  git("remote", "add", "upstream", "https://example.invalid/acme/demo.git");
  git("update-ref", "refs/remotes/upstream/main", "HEAD");
  git("symbolic-ref", "refs/remotes/upstream/HEAD", "refs/remotes/upstream/main");
  if (ahead) git("commit", "--allow-empty", "-qm", "Ahead");
  return at;
}
const landed = ["--landed", "--observation-until", UNTIL];
for (const [name, policy, ahead, flags, out, reason, digest] of [
  [
    "an unproven landing holds before the window",
    ASK,
    true,
    [...landed, "--remote", "upstream"],
    REMOTE + FETCH,
    "landed-unverified",
    undefined,
  ],
  [
    "a proven landing still observes the window",
    PROD,
    false,
    [...landed, "--remote", "upstream"],
    REMOTE + OBSERVE,
    "observation-window",
    inputs.landedWindow,
  ],
  [
    "a proven landing still needs approval",
    ASK + "- Prod-remote: upstream\n",
    false,
    ["--landed"],
    "remote: upstream (source: Prod-remote)\n" + APPROVE,
    "prod-approval",
    inputs.landedAsk,
  ],
] as const)
  void test(`landed order: ${name}`, () => {
    const at = landedFixture(policy, ahead);
    assert.deepEqual(at.run(...flags), [3, out]);
    assert.equal(at.rows(), row(reason));
    if (digest !== undefined) assert.equal(read(at.index), entry(reason, digest));
  });

const oversized = "x".repeat(1024 * 1024 + 1) + "\n";
void test("prod-policy hold keeps Repo-name from an oversized policy", () => {
  const at = fixture();
  const policy = "## Orchestration\n- Repo-name: canonical\n- Prod: host-a\n- Prod: repeated\n";
  fs.writeFileSync(join(at.root, "AGENTS.md"), oversized + policy);
  assert.deepEqual(at.run(), [3, REPAIR]);
  assert.equal(at.rows(), row("prod-policy", "canonical"));
  assert.equal(read(at.index), entry("prod-policy", null, "{}", "canonical"));
});

void test("prod-policy hold names the checkout when the policy is unreadable", () => {
  const at = fixture();
  const checkout = join(at.root, "checkout");
  fs.mkdirSync(checkout);
  fs.writeFileSync(join(checkout, "AGENTS.md"), "## Orchestration\n- Repo-name: demo\n", {
    mode: 0,
  });
  const action = REPAIR.replace("ROOT", "ROOT/checkout");
  assert.deepEqual(at.run("--repo-dir", "checkout"), [3, action]);
  assert.equal(read(at.index), entry("prod-policy", null, "{}", "checkout"));
});

void test("oversized ignored AGENTS.md still resolves the hold", () => {
  const at = fixture();
  fs.mkdirSync(join(at.root, ".agents"));
  fs.writeFileSync(
    join(at.root, ".agents/orchestration.md"),
    "- Repo-name: canonical\n- Prod: host-a\n",
  );
  fs.writeFileSync(join(at.root, "AGENTS.md"), oversized);
  assert.deepEqual(at.run(), [3, PENDING]);
  assert.deepEqual(at.run("--plan-exception"), [0, PASS]);
  assert.equal(
    at.rows(),
    row("pending-land", "canonical") + row("resolved-exception", "canonical"),
  );
  assert.equal(read(at.index), null);
});

/** Every clock read is 5 s later, so a 30 s lock wait ends after a few attempts. */
function fastClock(): void {
  let at = 0;
  mock.method(performance, "now", () => (at += 5_000));
}
function whileLocked(path: string, work: () => void): void {
  const held = tryLockDb(path);
  assert.ok(held);
  try {
    work();
  } finally {
    held.release();
  }
}

void test("busy index lock warns", () => {
  const at = fixture();
  whileLocked(at.indexLock, () => {
    fastClock();
    assert.deepEqual(at.run(), [3, WARN + PENDING]);
  });
  assert.deepEqual([at.rows(), read(at.index)], [null, null]);
});

void test("busy writer lock warns and leaves the index", () => {
  const at = fixture();
  whileLocked(at.writerLock, () => {
    fastClock();
    assert.deepEqual(at.run(), [3, WARN + PENDING]);
  });
  assert.deepEqual([at.rows(), read(at.index)], [null, null]);
});

void test("repeated hold updates grants while the writer lock is busy", () => {
  const at = fixture();
  at.run();
  whileLocked(at.writerLock, () => {
    fastClock();
    assert.deepEqual(at.run("--window-approved"), [3, PENDING]);
  });
  assert.equal(at.rows(), row("pending-land"));
  assert.equal(read(at.index), entry("pending-land", inputs.pending, '{"override":true}'));
});

for (const [name, lock, content, mode] of [
  ["garbage writer", "writerLock", "not a database, only text\n".repeat(50), 0o600],
  ["unsafe writer", "writerLock", "", 0o644],
  ["unsafe index", "indexLock", "", 0o644],
] as const)
  void test(`${name} lock warns`, () => {
    const at = fixture();
    fs.writeFileSync(at[lock], content);
    fs.chmodSync(at[lock], mode);
    assert.deepEqual(at.run(), [3, WARN + PENDING]);
    assert.deepEqual([at.rows(), read(at.index)], [null, null]);
  });

const recorded = (at: ReturnType<typeof fixture>, before = "") => {
  assert.deepEqual(at.run(), [3, PENDING]);
  assert.equal(at.rows(), before + row("pending-land"));
  assert.equal(read(at.index), entry("pending-land", inputs.pending));
};

void test("first hold creates ledger and index", () => {
  const at = fixture();
  assert.deepEqual([read(at.ledger), read(at.index)], [null, null]);
  recorded(at);
  assert.equal(fs.statSync(at.index).mode & 0o777, 0o600);
});

void test("hold repairs a torn ledger tail", () => {
  const at = fixture();
  fs.writeFileSync(at.ledger, '{"event":"usage"}');
  recorded(at, '{"event":"usage"}\n');
});

void test("empty locks are initialised", () => {
  const at = fixture();
  for (const lock of [at.indexLock, at.writerLock]) fs.writeFileSync(lock, "", { mode: 0o600 });
  recorded(at);
  for (const lock of [at.indexLock, at.writerLock]) assert.equal(fs.statSync(lock).size, 8192);
});

void test("malformed index is replaced with a note", () => {
  const at = fixture();
  fs.writeFileSync(at.index, "{\n");
  assert.deepEqual(at.run(), [3, "note: invalid gate index entries ignored\n" + PENDING]);
  assert.equal(read(at.index), entry("pending-land", inputs.pending));
});

/** Every file on disk now belongs to someone else. */
function otherUser(): void {
  const uid = process.getuid?.() ?? 0;
  mock.method(process as { geteuid: () => number }, "geteuid", () => uid + 1);
}

void test("foreign ledger in an ordinary directory records the hold", () => {
  const at = fixture();
  fs.writeFileSync(at.ledger, "");
  otherUser();
  recorded(at);
});

type At = ReturnType<typeof fixture>;
const shapes: Record<string, (at: At) => void> = {
  "read-only ledger": (at) => {
    fs.writeFileSync(at.ledger, "", { mode: 0o444 });
    fs.writeFileSync(at.writerLock, "", { mode: 0o600 });
  },
  "directory ledger": (at) => fs.mkdirSync(at.ledger),
  "symlinked ledger": (at) => fs.symlinkSync("elsewhere.jsonl", at.ledger),
  "foreign ledger in a sticky directory": (at) => {
    fs.writeFileSync(at.ledger, "");
    fs.chmodSync(at.root, 0o1777);
    otherUser();
  },
  "unreadable index": (at) => fs.writeFileSync(at.index, "{}", { mode: 0 }),
  "symlinked index": (at) => fs.symlinkSync("elsewhere.json", at.index),
  "read-only writer lock": (at) => {
    fs.writeFileSync(at.ledger, "");
    fs.writeFileSync(at.writerLock, "", { mode: 0o444 });
  },
};
for (const [name, prepare] of Object.entries(shapes))
  void test(`${name} defers before any write`, () => {
    const at = fixture();
    prepare(at);
    const listing = () =>
      fs.readdirSync(at.root).map((file) => {
        const info = fs.lstatSync(join(at.root, file));
        return [file, info.mode, info.size, info.mtimeMs];
      });
    const before = listing();
    assert.equal(typeof at.run(), "string");
    assert.deepEqual(listing(), before);
  });
