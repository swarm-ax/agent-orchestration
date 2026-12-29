// What `escalate` answers when a file changes right after it takes the ledger lock, against Python
// with the same change at the same moment.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { delimiter, dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

import { withLedgerLock } from "../commands/ledger/store.ts";
import {
  argsOf,
  ledgerName,
  ledgerRow,
  runCases,
  sandbox,
  type Case,
  type Edit,
} from "./escalate-harness.process.test.ts";

let armed: string | undefined;
const exec = Object.getOwnPropertyDescriptor(DatabaseSync.prototype, "exec")
  ?.value as DatabaseSync["exec"];
DatabaseSync.prototype.exec = function (this: DatabaseSync, sql: string): void {
  exec.call(this, sql);
  if (armed === undefined || !sql.startsWith("BEGIN IMMEDIATE")) return;
  const script = armed;
  armed = undefined;
  execFileSync("sh", ["-c", script], { stdio: "ignore" });
};

const python = (process.env.PATH ?? "")
  .split(delimiter)
  .map((dir) => join(dir, "python3"))
  .find((file) => existsSync(file));
/** Runs orch.py with the event in the first connection that takes a write lock. */
const hook = `import os, runpy, sqlite3, subprocess, sys
connect = sqlite3.connect
class Connection(sqlite3.Connection):
    fired = False
    def _fire(self, sql):
        if "BEGIN IMMEDIATE" in sql.upper() and not Connection.fired:
            Connection.fired = True
            subprocess.run(["sh", os.path.join(os.path.dirname(os.path.abspath(__file__)), "event.sh")],
                           check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    def execute(self, sql, *args):
        result = super().execute(sql, *args)
        self._fire(sql)
        return result
    def executescript(self, sql):
        result = super().executescript(sql)
        self._fire(sql)
        return result
def monitored(*args, **kwargs):
    kwargs.setdefault("factory", Connection)
    return connect(*args, **kwargs)
sqlite3.connect = monitored
sys.argv = sys.argv[1:]
sys.path.insert(0, os.path.dirname(sys.argv[0]))
runpy.run_path(sys.argv[0], run_name="__main__")
`;

const inside = "docs/notes";
const assets = "home/.config/agent-orchestration/assets.yaml";
/** Arms one shell event, with `$1` the checkout, for whichever engine takes the lock next. */
const race =
  (event: string, before: Edit = () => undefined): Edit =>
  (config) => {
    // The copy Python runs on armed an event that this process never fired.
    armed = undefined;
    before(config);
    const checkout = join(config, "../../../orchard");
    const dir = join(checkout, "../..");
    mkdirSync(join(checkout, inside), { recursive: true });
    armed = `set -e; set -- '${checkout}'; ${event}`;
    writeFileSync(join(dir, "event.sh"), armed);
    writeFileSync(join(dir, "hook.py"), hook);
    const shim = `#!/bin/sh\nexec '${python ?? "python3"}' '${join(dir, "hook.py")}' "$@"\n`;
    writeFileSync(join(dir, "python3"), shim, { mode: 0o755 });
  };

const nested = `git init -q --template= -b main "$1/${inside}"`;
const own = `mkdir "$1/${inside}/.agents"; echo '- Repo-name: notes' > "$1/${inside}/.agents/orchestration.md"`;
const refused =
  "fix the selection receipt and rerun escalate: identity evidence changed before admission";
const spent: Edit = (config) => {
  for (const second of ["00", "01"])
    ledgerRow({
      ts: `2026-12-02T10:14:${second}+00:00`,
      event: "escalate",
      role: "implementer",
      from: "codex:gpt-6-2-sol@low",
      to: "codex:gpt-6-2-sol@medium",
      cause: "rework",
    })(config);
};

/** A lock file an earlier write left, so nothing on the host shows that this call took it. */
const locked: Edit = (config) => {
  withLedgerLock(join(config, "ledger.jsonl"), () => undefined);
};
const refusal = (name: string, event: string, spec: Partial<Case> = {}): Case => ({
  name,
  inside,
  edit: race(event),
  code: 1,
  says: refused,
  ...spec,
});
const written = (name: string, event: string, spec: Partial<Case> = {}): Case => ({
  name,
  inside,
  edit: race(event),
  says: "escalation 1 of 2",
  ...spec,
});
const loop = `ln -s AGENTS.md "$1/${inside}/AGENTS.md"`;
const without =
  (name: string): Edit =>
  (folder) => {
    rmSync(join(folder, name), { recursive: true, force: true });
  };
const [noAssets, noFolder] = [without("assets.yaml"), without(".")];
const pulled = ledgerRow({
  event: "review-round",
  run_id: "review-1",
  ref: "github.com-maintainers-orchard#41",
  result: "findings",
  finding_classes: { "regression-vs-base": 2 },
  ref_identity: {
    version: 1,
    authority: "github.com",
    repo_path: "maintainers/orchard",
    kind: "pr",
    item_id: "41",
    proof: { fetch: "github.com/maintainers/orchard" },
  },
});
const config = `git -C "$1" config fixture.key 1`;

runCases([
  refusal("a checkout created at the call refuses the rows", nested),
  refusal("a checkout created at the call refuses the rows under an old lock", nested, {
    edit: race(nested, locked),
  }),
  refusal("a checkout with its own policy refuses the rows", `${nested}; ${own}`),
  refusal("a checkout created at the call refuses the rows of a host without assets", nested, {
    edit: race(nested, noAssets),
  }),
  refusal("a checkout created at the call refuses the first rows of a new host", nested, {
    edit: race(nested, noFolder),
  }),
  refusal("a refusal keeps the review cap advisory", nested, {
    edit: race(nested, pulled),
    flags: { "--ref": "#41" },
    says: `advisory: #41 (cap) current=same shadow=unresolved\naction: ${refused}`,
  }),
  refusal("a policy file created beside the call refuses the rows", own),
  refusal("a linked checkout refuses the rows", `echo "gitdir: $1/.git" > "$1/${inside}/.git"`),
  refusal("the root's Git config refuses the rows of a call at the root", config, { inside: "" }),
  refusal(
    "a new commit refuses the rows of a call at the root",
    `git -C "$1" symbolic-ref HEAD refs/heads/other`,
    { inside: "" },
  ),
  ...[undefined, locked].map((before) =>
    refusal(
      `a policy file that cannot be read fails the write${before ? " under an old lock" : ""}`,
      loop,
      {
        edit: race(loop, before),
        says: "error: cannot record escalation in",
      },
    ),
  ),
  written(
    "a checkout between the root and the call does not",
    `git init -q --template= -b main "$1/docs"`,
  ),
  written("the root's Git config does not refuse a call below it", config),
  written("a checkout created below the call does not", nested, { inside: "" }),
  written(
    "a state folder made on a new host does not",
    `mkdir -p "$1/../${dirname(assets)}/plans"`,
    {
      edit: race(`mkdir -p "$1/../${dirname(assets)}/plans"`, noFolder),
    },
  ),
  written("a cap records its friction row whatever the checkout does", nested, {
    edit: race(nested, spent),
    code: 3,
    says: "escalation cap reached (2 of 2)",
  }),
]);

void test("a refusal under the lock leaves the ledger and assets as they were and frees the lock", (t) => {
  const { box, engine } = sandbox(t, race(nested), inside);
  const files = [ledgerName, assets];
  const read = () => files.map((name) => readFileSync(join(box, name), "utf8"));
  const before = read();
  const result = engine(argsOf({ name: "race" }));
  assert.equal(armed, undefined);
  assert.equal(result.status, "handled");
  assert.equal(result.exitCode, 1);
  assert.equal(result.stderr, "");
  assert.deepEqual(read(), before);
  const lock = new DatabaseSync(join(box, `${ledgerName}.write.lock.sqlite`));
  t.after(() => lock.close());
  lock.exec("BEGIN IMMEDIATE");
  lock.exec("ROLLBACK");
});

void test("assets that change under an old lock still go to Python with no row", (t) => {
  const { box, engine } = sandbox(t, race(`echo '# note' >> "$1/../${assets}"`, locked), inside);
  const before = readFileSync(join(box, ledgerName), "utf8");
  const result = engine(argsOf({ name: "race" }));
  assert.deepEqual([result.status, armed], ["defer", undefined]);
  assert.equal(readFileSync(join(box, ledgerName), "utf8"), before);
});

for (const [name, file, line] of [
  ["a ledger", ledgerName, '{"event":"usage"}'],
  ["assets", assets, "# note"],
] as const)
  void test(`${name} another writer makes on a new host under the lock stops the append`, (t) => {
    const event = `mkdir -p "$1/../${dirname(file)}"; echo '${line}' > "$1/../${file}"`;
    const { box, engine } = sandbox(t, race(event, noFolder), inside);
    const result = engine(argsOf({ name: "race" }));
    // The lock file this attempt made is a write, so the call fails instead of deferring.
    assert.equal(armed, undefined);
    assert.ok(result.status === "handled", JSON.stringify(result));
    assert.equal(result.exitCode, 1);
    assert.ok(result.stdout.startsWith("error: cannot record escalation in "), result.stdout);
    assert.equal(readFileSync(join(box, file), "utf8"), `${line}\n`);
    assert.equal(existsSync(join(box, ledgerName)), file === ledgerName);
  });
