// The PATH search for gh against real files (cases.md F2.2, review r1 F2, r2 R2a, r3 R3a) and the
// input files gh reads (r2 R2b, r3 R3a). Python execs each PATH entry in turn and skips one the kernel cannot
// run, where node hands an executable without a known header to /bin/sh. `probeGh` sorts each
// candidate, and each PATH below runs through Python's real `_gh` and the port's: the two agree,
// or the port defers. A timeout of zero shows why the port defers it (review r1 F1): CPython's
// outcome depends on whether gh starts.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";

import { spawnExec } from "../../../core/git-node.ts";
import { Defer } from "../../review/report-text.ts";
import { gh, plainFile, probeGh } from "./entry.ts";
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

/**
 * A fixture folder that is real, absolute, short and outside /dev (no TMPDIR is under /proc). The
 * engine's runner may set TMPDIR under /dev/shm, where `plainFile` admits nothing, and a long
 * TMPDIR pushes a shebang's newline past the 128 bytes the probe reads.
 */
function fixtures(prefix: string): string {
  const base = realpathSync.native(tmpdir());
  const fits = base.length <= 64 && !base.startsWith("/dev/");
  return mkdtempSync(join(fits ? base : realpathSync.native("/tmp"), prefix));
}

void test("probeGh sorts each PATH candidate as execve treats it", () => {
  const dir = fixtures("gh-path-");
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
  // r2 R2a: a shebang runs only through a native interpreter it names, as the kernel parses it.
  const bare = place("bare", "#!\necho '{}'\n");
  const comment = place("comment", "# /bin/sh\necho '{}'\n");
  const ghost = place("ghost", "#!/nonexistent/sh\necho '{}'\n");
  const crlf = place("crlf", "#!/bin/sh\r\necho '{}'\n");
  const spaced = place("spaced", "#! \t/bin/sh -e\necho '{}'\n");
  const long = place("long", `#!${"/".repeat(150)}bin/sh\necho '{}'\n`);
  const padded = place("padded", `#!/bin/sh${" ".repeat(130)}\necho '{}'\n`);
  const nested = place("nested", `#!${join(script, "gh")}\necho '{}'\n`);
  const nul = place("nul", "#!/bin/sh\0x\necho '{}'\n");
  const viaElf = place("via-elf", `#!${join(elf, "gh")}\n`);
  const viaMacho = place("via-macho", `#!${join(macho, "gh")}\n`);
  // r3 R3a: the kernel walks a path as written. It follows a link before a `..`, a file before a
  // `..` or a trailing `/` is no directory, and an empty entry or `~` is the cwd or a folder there.
  const actual = place("actual", `echo '${ROLLUP}'\n`);
  mkdirSync(join(actual, "sub"));
  const outer = place("other", null);
  symlinkSync("../actual/sub", join(outer, "link"));
  const dotdot = place("dotdot", "#!/bin/sh/../sh\necho '{}'\n");
  const slash = place("slash", "#!/bin/sh/\necho '{}'\n");
  place("~", SCRIPT);
  symlinkSync(script, join(dir, "to-script"));
  writeFileSync(join(dir, "gh"), `#!/bin/sh\necho '{"cwd":1}'\n`, { mode: 0o755 });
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
        bare,
        comment,
        ghost,
        crlf,
        spaced,
        long,
        padded,
        nested,
        nul,
        dotdot,
        slash,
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
      bare: "unsure",
      comment: "unsure",
      ghost: "unsure",
      crlf: "unsure",
      spaced: "runs",
      long: "unsure",
      padded: "unsure",
      nested: "unsure",
      nul: "runs",
      dotdot: "unsure",
      slash: "unsure",
      ...(asRoot ? {} : { unreadable: "unsure", locked: "denied" }),
    });
    assert.equal(probeGh("script/gh", dir), "runs", "a relative candidate resolves against cwd");
    assert.equal(probeGh("gh", script), "runs");
    assert.equal(probeGh(`${outer}/link/../gh`, "/"), "unsure", "the link, then `..`: actual/gh");
    assert.equal(probeGh("other/link/../gh", dir), "unsure");
    assert.equal(probeGh(`${script}/gh/../gh`, "/"), "missing", "a file before `..` is no folder");
    const darwin = [macho, fat, viaMacho, elf, plain, viaElf].map((at) =>
      probeGh(join(at, "gh"), "/", "darwin"),
    );
    assert.deepEqual(darwin, ["runs", "runs", "runs", "unsure", "unsure", "unsure"]);
    const linux = [macho, viaElf, elf, viaMacho].map((at) => probeGh(join(at, "gh"), "/", "linux"));
    assert.deepEqual(linux, ["unsure", "runs", "runs", "unsure"]);
    const other = [elf, viaElf].map((at) => probeGh(join(at, "gh"), "/", "freebsd"));
    assert.deepEqual(other, ["unsure", "unsure"]);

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
      [[bare], 10],
      [[ghost, plain], 10],
      [[spaced], 10],
      [[`${outer}/link/..`], 10],
      [["other/link/.."], 10],
      [[`${actual}/sub/..`], 10],
      [[`${missing}/../script`], 10],
      [[`${script}/gh/..`, plain], 10],
      [[dotdot, plain], 10],
      [["~"], 10],
      [[""], 10],
      [[join(dir, "to-script")], 10],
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
      const clock = { monotonic: () => 0 };
      const ctx = { exec: spawnExec, clock, probe: probeGh, plain: plainFile, cwd: dir };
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
        `${at("bare")} 10`,
        `${at("ghost")}:${plain} 10`,
        `${outer}/link/.. 10`,
        "other/link/.. 10",
        `${actual}/sub/.. 10`,
        `${script}/gh/..:${plain} 10`,
        `${dotdot}:${plain} 10`,
        ...(asRoot ? [] : [`${at("unreadable")} 10`]),
      ],
      "the port defers a gh without a known header, and a timeout of zero",
    );
    assert.deepEqual(python[1], ["OSError", "Exec format error"], "Python never runs plain gh");
    assert.deepEqual(python[2], ["ok", {}], "Python skips the plain gh and runs the next one");
    assert.deepEqual(python[11], ["TimeoutExpired", null], "CPython starts gh, then times out");
    assert.deepEqual(python[12], ["OSError", "No such file or directory"], "or cannot start it");
    assert.deepEqual(python[13], ["OSError", "Exec format error"], "an empty interpreter");
    assert.deepEqual(python[14], ["OSError", "Exec format error"], "a missing one, then plain gh");
    assert.deepEqual(
      [16, 20, 21].map((index) => python[index]),
      Array.from({ length: 3 }, () => ["OSError", "Exec format error"]),
      "the kernel runs actual/gh, and skips script/gh/../gh and an interpreter past a file",
    );
    assert.deepEqual(python[6], ["ok", { cwd: 1 }], "an empty entry is the cwd");
    for (const [index, run] of runs.entries())
      if (port[index] !== "defer") assert.deepEqual(port[index], python[index], run.join(" "));
  } finally {
    chmodSync(locked, 0o755);
    rmSync(dir, { recursive: true, force: true });
  }
});

void test("plainFile admits only a regular file outside /dev and /proc (r2 R2b, r3 R3a)", () => {
  const dir = fixtures("gh-input-");
  const shm = existsSync("/dev/shm") ? mkdtempSync("/dev/shm/gh-input-") : undefined;
  try {
    writeFileSync(join(dir, "body.json"), "{}");
    symlinkSync(join(dir, "body.json"), join(dir, "link"));
    symlinkSync("/dev/stdin", join(dir, "stdin"));
    symlinkSync("/proc/self", join(dir, "self"));
    mkdirSync(join(dir, "sub"));
    // r3 R3a: gh opens the path as written, through a link before `..`.
    mkdirSync(join(dir, "actual/sub"), { recursive: true });
    mkdirSync(join(dir, "other"));
    symlinkSync("../actual/sub", join(dir, "other/link"));
    symlinkSync("/dev/stdin", join(dir, "actual/body.json"));
    writeFileSync(join(dir, "other/body.json"), "{}");
    symlinkSync("/proc/self/fd", join(dir, "other/fd"));
    writeFileSync(join(dir, "other/environ"), "{}");
    const rows: [string, boolean][] = [
      ["body.json", true],
      [join(dir, "body.json"), true],
      ["link", false],
      ["stdin", false],
      ["self/environ", false],
      ["/proc/self/environ", false],
      ["/dev/null", false],
      ["/dev/stdin", false],
      ["sub", false],
      ["missing", false],
      ["other/link/../body.json", false],
      ["other/fd/../environ", false],
      ["body.json/../body.json", false],
      ["sub/../body.json", true],
    ];
    if (shm !== undefined) {
      writeFileSync(join(shm, "body.json"), "{}");
      rows.push([join(shm, "body.json"), false]);
    }
    for (const [path, expected] of rows) assert.equal(plainFile(path, dir), expected, path);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    if (shm !== undefined) rmSync(shm, { recursive: true, force: true });
  }
});
