// Explicit unbound worker runs append one receipt under the ledger writer lock.
// Never take a reviews lock, invent a ref, rerank after admission, or defer after locking.
// Unsupported layouts, custom inputs, gates and unsafe files stay effect-free deferrals.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join, resolve } from "node:path";
import test from "node:test";

import { fixture, type Box } from "../../tooling/parity/select-journal-fixture.ts";
import { pythonRegex } from "../parity/regex.ts";
import { runSelect } from "./entry.ts";

const args = [
  "--run-id",
  "turn-a",
  "--available",
  "codex:gpt-6-2-sol",
  "--complexity",
  "standard",
  "--risk",
  "low",
  "--now",
  "2026-11-20T21:00:00Z",
];
const scripts = resolve(import.meta.dirname, "../../../skills/agent-orchestration/scripts");
const oracle = String.raw`
import sys, os, contextlib
sys.path.insert(0,sys.argv.pop(1))
import orch
ledger=orch._sibling_module("orch_ledger")
original=ledger._sqlite_lock
event=sys.argv.pop(1)
@contextlib.contextmanager
def locked(path,*args,**kwargs):
    global event
    if path.endswith(".write.lock.sqlite"):
        assets=os.environ["AGENT_ORCHESTRATION_ASSETS"]
        if event=="remove": os.unlink(assets)
        if event=="replace":
            os.rename(assets,assets+".before")
            open(assets,"w").write("providers: []\n")
        if event=="edit": open(assets,"a").write("# changed\n")
        if event=="rival":
            with open(path.removesuffix(".write.lock.sqlite"),"a") as f:
                f.write('{"event":"select-receipt","run_id":"turn-a"}\n')
        event="done"
    with original(path,*args,**kwargs): yield
ledger._sqlite_lock=locked
if event=="interrupt":
    @contextlib.contextmanager
    def interrupted(path):
        with open(path,"a") as f:
            class Broken:
                def write(self,line):
                    f.write(line[:10])
                    raise OSError("interrupted")
            yield Broken()
    ledger._ledger_writer=interrupted
sys.exit(orch.main())
`;
function before(b: Box, event: string) {
  const file = b.env.assetsPath;
  if (event === "remove") fs.unlinkSync(file);
  if (event === "replace") {
    fs.renameSync(file, file + ".before");
    fs.writeFileSync(file, "providers: []\n");
  }
  if (event === "edit") fs.appendFileSync(file, "# changed\n");
  if (event === "rival")
    fs.appendFileSync(b.ledger, '{"event":"select-receipt","run_id":"turn-a"}\n');
}
function effects(b: Box) {
  const home = join(b.root, "home");
  return fs
    .readdirSync(home)
    .sort()
    .map((name) => {
      const path = join(home, name);
      if (!fs.statSync(path).isFile()) return [name];
      if (name.endsWith(".sqlite")) return [name, fs.statSync(path).size];
      const bytes = fs.readFileSync(path, "utf8");
      return [
        name,
        bytes.replaceAll(
          pythonRegex('"idempotency_key":"[0-9a-f]{32}"', "g"),
          '"idempotency_key":"uuid"',
        ),
      ];
    });
}
for (const event of [
  "ok",
  "outside",
  "review",
  "remove",
  "replace",
  "edit",
  "rival",
  "interrupt",
]) {
  await test("unbound receipt: " + event, () =>
    fixture((b) =>
      fixture((p) => {
        fs.unlinkSync(b.ledger);
        fs.unlinkSync(p.ledger);
        if (event === "outside")
          for (const box of [p, b]) {
            fs.rmSync(join(box.work, ".git"), { recursive: true });
            fs.unlinkSync(join(box.work, "AGENTS.md"));
          }
        const argv =
          event === "review"
            ? [...args, "--role", "reviewer", "--implementer", "claude-opus-5-5"]
            : args;
        const expected = spawnSync(
          "python3",
          ["-I", "-c", oracle, scripts, event, "select", ...argv],
          {
            env: { ...p.env.env, _AO_HANDED_OFF: "1" },
            cwd: p.work,
            encoding: "utf8",
            timeout: 15000,
          },
        );
        assert.ifError(expected.error);
        assert.equal(
          expected.status,
          ["rival", "interrupt"].includes(event) ? 1 : 0,
          expected.stderr,
        );
        const original = fs.writeSync;
        if (event === "interrupt") {
          fs.writeSync = new Proxy(original, {
            apply(target, self, params) {
              const data: unknown = params[1];
              if (
                Buffer.isBuffer(data) &&
                data.toString().startsWith('{"event":"select-receipt"')
              ) {
                original(params[0] as number, data.subarray(0, 10));
                throw new Error("interrupt");
              }
              return Reflect.apply(target, self, params) as number;
            },
          });
          syncBuiltinESMExports();
        }
        try {
          const actual = runSelect(argv, {
            ...b.env,
            selectHooks: { beforeLock: () => before(b, event) },
          });
          assert.deepEqual(actual, {
            kind: "handled",
            exitCode: expected.status,
            stdout: expected.stdout,
            stderr: expected.stderr,
          });
          assert.deepEqual(effects(b), effects(p));
        } finally {
          fs.writeSync = original;
          syncBuiltinESMExports();
        }
      }),
    ),
  );
}

for (const kind of [
  "fifo",
  "directory",
  "gate",
  "cache",
  "catalog",
  "plans",
  "redirect",
  "unknown",
]) {
  await test("unbound receipt defers before effects: " + kind, () =>
    fixture((b) => {
      const argv = [...args];
      if (kind !== "cache") fs.unlinkSync(b.ledger);
      const local = join(b.root, "home", "catalog.local.yaml");
      if (kind === "directory") fs.mkdirSync(local);
      if (kind === "fifo") assert.equal(spawnSync("mkfifo", [local]).status, 0);
      if (kind === "gate") fs.writeFileSync(b.ledger + ".gates.json", "{}");
      if (kind === "redirect") fs.symlinkSync("missing", b.ledger);
      if (kind === "catalog" || kind === "plans") {
        assert.equal(spawnSync("mkfifo", [local]).status, 0);
        argv.push(kind === "catalog" ? "--catalog" : "--plans-dir", local);
      }
      if (kind === "unknown") {
        fs.rmSync(join(b.work, ".git"), { recursive: true });
        fs.rmSync(join(b.work, "AGENTS.md"));
        const dir = join(b.root, "work-0123abcd");
        fs.mkdirSync(dir);
        b.env.cwd = dir;
        b.env.repoRoot = dir;
      }
      const dir = join(b.root, "home");
      const entries = fs.readdirSync(dir);
      const script = `import {runSelect} from "${import.meta.resolve("./entry.ts")}";
const [args,env]=JSON.parse(process.argv[1]);
const r=runSelect(args,env);
process.exitCode=r.kind==="defer"?0:1;`;
      const child = spawnSync(
        process.execPath,
        ["--input-type=module", "-e", script, JSON.stringify([argv, b.env])],
        { env: b.env.env, cwd: b.work, timeout: 15000, encoding: "utf8" },
      );
      assert.ifError(child.error);
      assert.equal(child.status, 0, child.stderr);
      assert.equal(child.stdout + child.stderr, "");
      assert.deepEqual(fs.readdirSync(dir), entries);
    }),
  );
}
