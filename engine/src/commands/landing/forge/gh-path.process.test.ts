// The PATH search for gh against real files (cases.md F2.2, review r1 F2). Python execs each PATH
// entry in turn and skips one the kernel cannot run, where node hands an executable without a
// known header to /bin/sh. `probeGh` sorts each candidate, and each PATH below runs through
// Python's real `_gh` and the port's: the two agree, or the port defers. A timeout of zero shows
// why the port defers it (review r1 F1): CPython's outcome depends on whether gh starts.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";

import { spawnExec } from "../../../core/git-node.ts";
import { Defer } from "../../review/report-text.ts";
import { gh, probeGh } from "./entry.ts";
import { raised } from "./gh-harness.process.test.ts";

const root = resolve(import.meta.dirname, "../../../../..");
const oracle = String.raw`
import json, os, sys
sys.path.insert(0, "skills/agent-orchestration/scripts")
import orch
landing = orch._sibling_module("orch_landing")
os.chdir(sys.argv[1])
out = []
for path, timeout in json.loads(sys.stdin.read()):
    os.environ["PATH"] = path
    try:
        out.append(["ok", landing._gh("h", "x", timeout=timeout)])
    except OSError as exc:
        out.append(["OSError", exc.strerror])
    except Exception as exc:
        out.append([type(exc).__name__, getattr(exc, "returncode", None)])
print(json.dumps(out))
`;
const ROLLUP = `{"headRefOid":"${"a".repeat(40)}","statusCheckRollup":[]}`;
const SCRIPT = "#!/bin/sh\necho '{}'\n";
const asRoot = process.getuid?.() === 0;

void test("probeGh sorts each PATH candidate as execve treats it", () => {
  const dir = mkdtempSync(join(tmpdir(), "gh-path-"));
  const place = (name: string, content: string | Uint8Array | null, mode = 0o755) => {
    const at = join(dir, name);
    mkdirSync(at);
    if (content !== null) writeFileSync(join(at, "gh"), content, { mode });
    return at;
  };
  const script = place("script", SCRIPT);
  const plain = place("plain", `echo '${ROLLUP}'\n`);
  const empty = place("empty", "");
  const binary = place("binary", Uint8Array.from([0, 1, 0x23, 0x21]));
  const noexec = place("noexec", SCRIPT, 0o644);
  const unreadable = place("unreadable", SCRIPT, 0o111);
  const missing = place("missing", null);
  const folder = place("folder", null);
  mkdirSync(join(folder, "gh"));
  const native = place("native", null);
  symlinkSync("/usr/bin/true", join(native, "gh"));
  const elf = place("elf", Uint8Array.from([0x7f, 0x45, 0x4c, 0x46, 2]));
  const loop = place("loop", null);
  symlinkSync("gh", join(loop, "gh"));
  const locked = place("locked", SCRIPT);
  const macho = place("macho", Uint8Array.from([0xcf, 0xfa, 0xed, 0xfe, 7]));
  const fat = place("fat", Uint8Array.from([0xca, 0xfe, 0xba, 0xbe, 0]));
  const notdir = join(script, "gh");
  chmodSync(locked, 0);
  try {
    const kinds = Object.fromEntries(
      Object.entries({
        script,
        plain,
        empty,
        binary,
        noexec,
        missing,
        folder,
        native,
        loop,
        notdir,
      })
        .concat(
          asRoot
            ? []
            : [
                ["unreadable", unreadable],
                ["locked", locked],
              ],
        )
        .map(([name, at]) => [name, probeGh(join(at, "gh"), "/")]),
    );
    assert.deepEqual(kinds, {
      script: "runs",
      plain: "unsure",
      empty: "unsure",
      binary: "unsure",
      noexec: "denied",
      missing: "missing",
      folder: "denied",
      native: "runs",
      loop: "unsure",
      notdir: "missing",
      ...(asRoot ? {} : { unreadable: "unsure", locked: "denied" }),
    });
    assert.equal(probeGh("script/gh", dir), "runs", "a relative candidate resolves against cwd");
    assert.equal(probeGh("gh", script), "runs");
    const darwin = [macho, fat, script, elf, plain].map((at) =>
      probeGh(join(at, "gh"), "/", "darwin"),
    );
    assert.deepEqual(darwin, ["runs", "runs", "runs", "unsure", "unsure"]);
    const linux = [macho, script, elf].map((at) => probeGh(join(at, "gh"), "/", "linux"));
    assert.deepEqual(linux, ["unsure", "runs", "runs"]);
    const other = [elf, script].map((at) => probeGh(join(at, "gh"), "/", "freebsd"));
    assert.deepEqual(other, ["unsure", "runs"]);

    const rows: [string[], number][] = [
      [[script], 10],
      [[plain], 10],
      [[plain, script], 10],
      [[empty], 10],
      [[binary, script], 10],
      [[loop, script], 10],
      [[missing, noexec, folder, notdir, "", script], 10],
      [[missing, noexec], 10],
      [[missing], 10],
      [[native], 10],
      [["script"], 10],
      [[script], 0],
      [[missing], 0],
      ...(asRoot
        ? []
        : ([
            [[locked, script], 10],
            [[unreadable], 10],
          ] as [string[], number][])),
    ];
    const runs = rows.map(([entries, timeout]) => [entries.join(":"), timeout] as const);
    const result = spawnSync("python3", ["-c", oracle, dir], {
      cwd: root,
      encoding: "utf8",
      env: { ...process.env, AO_NO_DAEMON: "1" },
      input: JSON.stringify(runs),
    });
    assert.equal(result.status, 0, result.stderr);
    const python = JSON.parse(result.stdout) as unknown[];
    const port = runs.map(([path, timeout]) => {
      const ctx = { exec: spawnExec, clock: { monotonic: () => 0 }, probe: probeGh, cwd: dir };
      try {
        return [
          "ok",
          Object.fromEntries(gh({ ...ctx, env: { PATH: path } }, "h", ["x"], { timeout })),
        ];
      } catch (error) {
        if (error instanceof Defer) return "defer";
        const [name, , attrs] = raised(error);
        return [name, name === "OSError" ? (attrs as unknown[])[1] : null];
      }
    });
    const deferred = runs.filter((_, index) => port[index] === "defer").map((run) => run.join(" "));
    const at = (name: string) => join(dir, name);
    assert.deepEqual(
      deferred,
      [
        `${at("plain")} 10`,
        `${at("plain")}:${script} 10`,
        `${at("empty")} 10`,
        `${at("binary")}:${script} 10`,
        `${at("loop")}:${script} 10`,
        `${script} 0`,
        `${missing} 0`,
        ...(asRoot ? [] : [`${at("unreadable")} 10`]),
      ],
      "the port defers a gh without a known header, and a timeout of zero",
    );
    assert.deepEqual(python[1], ["OSError", "Exec format error"], "Python never runs plain gh");
    assert.deepEqual(python[2], ["ok", {}], "Python skips the plain gh and runs the next one");
    assert.deepEqual(python[11], ["TimeoutExpired", null], "CPython starts gh, then times out");
    assert.deepEqual(python[12], ["OSError", "No such file or directory"], "or cannot start it");
    for (const [index, run] of runs.entries())
      if (port[index] !== "defer") assert.deepEqual(port[index], python[index], run.join(" "));
  } finally {
    chmodSync(locked, 0o755);
    rmSync(dir, { recursive: true, force: true });
  }
});
