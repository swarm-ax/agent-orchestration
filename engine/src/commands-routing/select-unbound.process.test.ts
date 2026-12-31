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
import { resetWrite, writeGuard } from "../slice-router/wrote.ts";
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
// Layouts, unreadable rows and gate indexes another writer leaves while this call waits.
const handedOff = [
  "link",
  "link-file",
  "order",
  "split",
  "split-duplicate",
  "rollup",
  "carriage",
  "directory",
  "unreadable",
  "encoding",
  "rollup-bad",
  "gate-link",
  "gate-retry",
  "host-order",
  "host-split",
];
// Handled natively at the same point.
const rivals = [
  "host-edit",
  "host-delete",
  "host-empty",
  "host-duplicate",
  "gate",
  "keys",
  "same",
  "usage",
  "usage-order",
  "usage-rows",
  "usage-rival",
];
const rival = String.raw`
import os,sys,subprocess,json,hashlib
from pathlib import Path
event=sys.argv[1]
host=Path(os.environ["XDG_STATE_HOME"])/"agent-orchestration"/"host-id"
ledger=Path(os.environ["AGENT_ORCHESTRATION_ASSETS"]).with_name("ledger.jsonl")
if event=="host-edit": host.write_text("new")
if event=="host-delete": host.unlink()
if event=="host-empty": host.write_text("")
if event=="host-duplicate":
    ledger.write_text('{"event":"select-receipt","run_id":"turn-a"}\n')
if event=="keys":
    ledger.write_text('{"event":"select","run_id":"turn-a","run_id":"turn-b"}\n')
def beside(suffix): return Path(str(ledger)+suffix)
def orch(run, offer, *extra):
    subprocess.run([sys.executable,"-I",sys.argv[2]+"/orch.py","select","--available",offer,"--complexity","standard","--risk","low","--run-id",run,"--now","2026-11-20T21:00:00Z",*extra],stdout=subprocess.DEVNULL,timeout=10)
if event in ("gate","same","gate-link","gate-retry"):
    orch("other","other:missing")
    index=beside(".gates.json")
    state=json.loads(index.read_text())
    entry,=state.values()
    if event=="same":
        sys.path.insert(0,sys.argv[2])
        import orch as core
        from argparse import Namespace
        ap=os.environ["AGENT_ORCHESTRATION_ASSETS"]
        a=Namespace(complexity="standard",risk="low",available="codex:gpt-6-2-sol",ui=False,fail_on_low=False)
        inputs=core._selection_gate_inputs(a,core._assets_at(ap),core.load_catalog_with_local(core.DEF_CATALOG,ap))
        entry["inputs"]=core._sibling_module("orch_gate_state")._gate_digest(inputs)
        entry["retry_after"]=None
    if event=="gate-retry": entry["retry_after"]="2026-W47-5"
    index.write_text(json.dumps(state))
    if event=="gate-link":
        index.rename(beside(".moved"))
        index.symlink_to(beside(".moved").name)
if event=="link": ledger.symlink_to("other.jsonl")
if event=="link-file":
    beside(".target").write_text('{"event":"note"}\n')
    ledger.symlink_to("ledger.jsonl.target")
if event.startswith("usage"): beside(".usage.jsonl").write_text("")
if event=="usage-order": beside(".order").write_text("")
if event=="usage-rows": ledger.write_text('{"event":"select","run_id":"turn-b"}\n')
if event=="usage-rival": ledger.write_text('{"event":"select","run_id":"turn-a"}\n')
if event=="rollup-bad": beside(".rollup").write_text("{")
if event=="encoding": ledger.write_bytes(b'{"event":"select","run_id":"\xff"}\n')
if event=="unreadable":
    ledger.write_text("")
    ledger.chmod(0)
if event in ("order","host-order"): beside(".order").write_text("")
if event in ("split","split-duplicate","host-split"):
    ap=ledger.with_name("split.yaml")
    ap.write_text(ledger.with_name("assets.yaml").read_text()+"preferences:\n  ledger:\n    layout: split\n")
    orch("turn-a" if event=="split-duplicate" else "other","codex:gpt-6-2-sol","--assets",str(ap))
    assert beside(".order").read_bytes()
if event=="rollup":
    beside(".rollup-0000000000000001").write_text('{"event":"note"}\n')
    beside(".rollup").write_text('{"version":1,"through":"0000000000000001","sources":{}}')
if event=="carriage": ledger.write_bytes(b'{"event":"select","run_id":"b"}\r{"event":"note"}\n')
if event=="directory": ledger.mkdir()
`;
const oracle = String.raw`
import sys, os, contextlib
scripts=sys.argv.pop(1)
sys.path.insert(0,scripts)
rival=sys.argv.pop(1)
rivals=sys.argv.pop(1).split(",")
import orch
ledger=orch._sibling_module("orch_ledger")
original=ledger._sqlite_lock
event=sys.argv.pop(1)
@contextlib.contextmanager
def locked(path,*args,**kwargs):
    global event
    if path.endswith(".write.lock.sqlite"):
        if event in rivals:
            import subprocess
            subprocess.run([sys.executable,"-I","-c",rival,event,scripts],check=True,timeout=12)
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
  if ([...rivals, ...handedOff].includes(event)) {
    const r = spawnSync("python3", ["-I", "-c", rival, event, scripts], {
      env: { ...b.env.env, _AO_HANDED_OFF: "1" },
      cwd: b.work,
      timeout: 12000,
    });
    assert.equal(r.status, 0);
  }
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
      const info = fs.lstatSync(path);
      if (info.isSymbolicLink()) return [name, fs.readlinkSync(path)];
      if (!info.isFile()) return [name];
      if (name.endsWith(".sqlite")) return [name, fs.statSync(path).size];
      if ((info.mode & 0o400) === 0) return [name, "unreadable"];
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
const normalize = (value: string, box: Box) =>
  value.replaceAll(box.root, "ROOT").replaceAll(pythonRegex("[0-9a-f]{32}", "g"), "UUID");
function snapshot(box: Box) {
  const dir = join(box.root, "home", "state", "agent-orchestration");
  const id = join(dir, "host-id");
  return normalize(
    JSON.stringify([
      effects(box),
      fs.existsSync(id) ? fs.readFileSync(id, "utf8") : null,
      fs.existsSync(dir) ? fs.readdirSync(dir).sort() : [],
    ]),
    box,
  );
}
// Lock databases and the selection cache are derived files; a retry can add one more of each.
const kept = (box: Box) =>
  effects(box).filter(
    ([name]) =>
      pythonRegex(String.raw`\.(sqlite|selection-cache\.json)\Z`).test(String(name)) === false,
  );
/** `orch.py` with `event` applied where the call takes the writer lock; "" runs it as it is. */
const python = (box: Box, event: string, argv: string[]) => {
  const all = [...rivals, ...handedOff].join(",");
  const run = spawnSync(
    "python3",
    ["-I", "-c", oracle, scripts, rival, all, event, "select", ...argv],
    {
      env: { ...box.env.env, _AO_HANDED_OFF: "1" },
      cwd: box.work,
      encoding: "utf8",
      timeout: 15000,
    },
  );
  assert.ifError(run.error);
  return run;
};
for (const event of handedOff) {
  await test("unbound receipt hands off at the lock: " + event, () =>
    fixture((b) =>
      fixture((p) => {
        for (const box of [b, p]) {
          fs.unlinkSync(box.ledger);
          if (event.startsWith("host-")) box.env.env = { ...box.env.env, AO_HOST_ID: "" };
        }
        resetWrite();
        let left = "";
        const actual = runSelect(args, {
          ...b.env,
          selectHooks: {
            beforeLock: () => {
              before(b, event);
              left = snapshot(b);
            },
          },
        });
        assert.equal(actual.kind, "defer", JSON.stringify(actual));
        assert.equal(writeGuard(["select"]), undefined);
        const lock = '["ledger.jsonl.write.lock.sqlite",8192],';
        assert.equal(
          snapshot(b).replace(lock, ""),
          left.replace(lock, ""),
          "wrote before deferring",
        );
        const expected = python(p, event, args);
        const rerun = python(b, "", args);
        assert.deepEqual(
          [rerun.status, rerun.stdout, normalize(rerun.stderr, b)],
          [expected.status, expected.stdout, normalize(expected.stderr, p)],
        );
        const receipts = (box: Box) => JSON.stringify(kept(box)).split("turn-a").length;
        if (event === "split-duplicate") assert.equal(receipts(b), receipts(p));
        else
          assert.equal(
            normalize(JSON.stringify(kept(b)), b),
            normalize(JSON.stringify(kept(p)), p),
          );
      }),
    ),
  );
}

for (const event of [
  ...rivals,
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
        if (event.startsWith("host-"))
          for (const box of [p, b]) {
            box.env.env = { ...box.env.env, AO_HOST_ID: "" };
            const dir = join(box.root, "home", "state", "agent-orchestration");
            if (event !== "host-duplicate") {
              fs.mkdirSync(dir, { recursive: true });
              fs.writeFileSync(join(dir, "host-id"), "old");
            }
          }
        if (event === "same")
          for (const box of [p, b])
            fs.appendFileSync(
              box.env.assetsPath,
              "    aliases:\n      t3: [codex_x]\n      cli: [cx]\n",
            );
        if (event === "outside")
          for (const box of [p, b]) {
            fs.rmSync(join(box.work, ".git"), { recursive: true });
            fs.unlinkSync(join(box.work, "AGENTS.md"));
          }
        const argv =
          event === "review"
            ? [...args, "--role", "reviewer", "--implementer", "claude-opus-5-5"]
            : args;
        const expected = python(p, event, argv);
        assert.equal(
          expected.status,
          ["host-duplicate", "rival", "interrupt", "usage-rival"].includes(event) ? 1 : 0,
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
          assert.deepEqual(
            { ...actual, stderr: actual.kind === "handled" ? normalize(actual.stderr, b) : "" },
            {
              kind: "handled",
              exitCode: expected.status,
              stdout: expected.stdout,
              stderr: normalize(expected.stderr, p),
            },
          );
          if (event === "usage-rival") assert.deepEqual(kept(b), kept(p));
          else assert.equal(snapshot(b) === snapshot(p), true, "writes differ");
          if (event === "gate" || event === "same") {
            assert.equal(fs.existsSync(b.ledger + ".gates.json"), false);
            const last = fs.readFileSync(b.ledger, "utf8").trimEnd().split("\n").at(-1);
            const reason = event === "same" ? "resolved-unchanged" : "resolved-changed";
            assert.equal(last?.includes(`"reason":"${reason}"`), true);
          }
        } finally {
          fs.writeSync = original;
          syncBuiltinESMExports();
        }
      }),
    ),
  );
}

for (const kind of [
  ".order",
  ".usage.jsonl",
  "fifo",
  "directory",
  "gate",
  "cache",
  "catalog",
  "plans",
  "redirect",
  "existing-link",
  "unknown",
]) {
  await test("unbound receipt defers before effects: " + kind, () =>
    fixture((b) => {
      const argv = [...args];
      if (kind !== "cache") fs.unlinkSync(b.ledger);
      const local = join(b.root, "home", "catalog.local.yaml");
      if (kind.startsWith(".")) fs.writeFileSync(b.ledger + kind, "");
      if (kind === "directory") fs.mkdirSync(local);
      if (kind === "fifo") assert.equal(spawnSync("mkfifo", [local]).status, 0);
      if (kind === "gate") fs.writeFileSync(b.ledger + ".gates.json", "{}");
      if (kind === "redirect") fs.symlinkSync("missing", b.ledger);
      if (kind === "existing-link") {
        fs.writeFileSync(b.ledger + ".target", "");
        fs.symlinkSync(b.ledger + ".target", b.ledger);
      }
      if (kind === "existing-link" || kind.startsWith("."))
        b.env.env = { ...b.env.env, AO_LEDGER_CACHE: "0" };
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
