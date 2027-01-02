import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs, {
  chmodSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { mock } from "node:test";

import { pythonRegex } from "../../parity/regex.ts";
import { runOpsCommand, type OpsCommandResult } from "./entry.ts";

// What the port must not decide: each case defers (so Python runs) and leaves the sandbox exactly
// as it was, with no lock file and no host identity created. A failure after the first byte of
// the row is the opposite: it is final and loud, never a defer, because a rerun would repeat it.
const SYNC = pythonRegex(String.raw`\b(?:l?statSync|existsSync|accessSync)\(`);
const root0 = typeof process.getuid === "function" && process.getuid() === 0;
const CFG = "home/.config/agent-orchestration/";
const STATE = "home/.local/state/agent-orchestration/";
const LEDGER = `${CFG}ledger.jsonl`;
const LOCK = `${LEDGER}.write.lock.sqlite`;
const ID = ["--from", "manual", "--run-id", "r1", "--role", "reviewer"];
const NOW = ["--now", "2026-12-21T10:00:00+01:00"];
const U = (...more: string[]): string[] => [...ID, ...NOW, ...more];
const key = createHash("sha256").update('["manual", "r1"]').digest("hex");
const row = (event: string): string => JSON.stringify({ event, run_key: key }) + "\n";
const policy = '## Orchestration\n- Ledger: {"daily_timezone":"Not/A_Zone"}\n';
const limits = (...lines: string[]): string =>
  `preferences:\n  ledger:\n    usage_enabled: true\n${lines.join("\n")}\n`;

type Layout = {
  files?: Record<string, string | Uint8Array>;
  links?: Record<string, string>;
  fifos?: string[];
  modes?: Record<string, number>;
  git?: string;
  cwd?: string;
  env?: Record<string, string | undefined>;
  bare?: boolean;
};
type Case = Layout & { name: string; args: string[] };
const no = (name: string, args: string[], layout: Layout = {}): Case => ({ name, args, ...layout });
const files = (body: Record<string, string | Uint8Array>): Layout => ({ files: body });
const each = <T>(items: T[], make: (item: T) => Case): Case[] => items.map(make);

// `orch.py` rewrites a ref that starts with `scheme://` (userinfo, forge query and fragment) or
// rejects it with exit 2 before `usage` runs; the port cannot, so any `://` defers.
const URL_REFS = [
  "https://user:pass@github.com/o/r/pull/1",
  "https://ghp_1234567890abcdef@github.com/o/r/pull/1",
  "https://github.com/o/r/pull/1?access_token=tok",
  "https://example.com/item?access_token=tok",
  "https://github.com/o/r/pull/1#issuecomment-1",
  "https://github.com/o/r/pull/1",
  "https://[bad/pull/1",
  " https://user:pw@github.com/o/r/pull/1",
  "ssh://user:pass@github.com/o/r",
  "HTTPS://github.com/o/r/pull/1",
];

const deferred: Case[] = [
  no("a linked ledger", U(), {
    files: { "work/real": "" },
    links: { [LEDGER]: "../../../work/real" },
  }),
  no("a dangling linked ledger", U(), { links: { [LEDGER]: "gone" } }),
  no("a FIFO ledger", U(), { fifos: [LEDGER] }),
  no("a ledger that is a directory", U(), files({ [`${LEDGER}/x`]: "" })),
  no("a linked lock", U(), { links: { [LOCK]: "elsewhere" } }),
  no("a FIFO lock", U(), { fifos: [LOCK] }),
  no("a lock that is a directory", U(), files({ [`${LOCK}/x`]: "" })),
  no("/dev/zero as the ledger", U("--ledger", "/dev/zero")),
  no("a ledger below a file", U("--ledger", "f/l.jsonl"), files({ "work/f": "x" })),
  ...each(["..", "."], (name) => no(`a ledger named ${name}`, U("--ledger", name))),
  no("a host identity that is a dangling link", U(), {
    bare: true,
    links: { [`${STATE}host-id`]: "gone" },
  }),
  no("an empty host identity", U(), files({ [`${STATE}host-id`]: "\n" })),
  ...each([".order", ".usage.jsonl", ".rollup", ".x"], (tail) =>
    no(`a ledger layout with ${tail}`, U(), files({ [`${LEDGER}${tail}`]: "" })),
  ),
  no("a ledger without a final newline", U(), files({ [LEDGER]: row("usage").trimEnd() })),
  no("a ledger that is not UTF-8", U(), files({ [LEDGER]: Uint8Array.from([0x7b, 0xff, 0x0a]) })),
  no(
    "an integer beyond Python's digit limit",
    U(),
    files({
      [LEDGER]: `{"event":"usage","n":${"9".repeat(5000)}}\n`,
      [`${CFG}assets.yaml`]: limits("    usage_max_rows: 1"),
    }),
  ),
  ...each(["layout: split", "rotate_bytes: 100"], (line) =>
    no(`ledger preference ${line}`, U(), files({ [`${CFG}assets.yaml`]: limits(`    ${line}`) })),
  ),
  no("a plans option that is a file", U("--plans-dir", "p"), files({ "work/p": "" })),
  no("a plans option under ~", U("--plans-dir", "~/p")),
  no("an assets option with two leading slashes", U("--assets", "/%S/work/e/assets.yaml"), {
    files: { "work/e/assets.yaml": limits() },
  }),
  no("an agents policy", U(), { git: "work", ...files({ "work/AGENTS.md": policy }) }),
  no("an agents policy behind a GIT_WORK_TREE that is no directory", U(), {
    git: "work",
    env: { GIT_WORK_TREE: "/no-such-tree" },
    ...files({ "work/AGENTS.md": policy }),
  }),
  no("an agents policy above the directory", U(), {
    git: "work",
    cwd: "work/sub",
    files: { "work/AGENTS.md": policy, "work/sub/x": "" },
  }),
  no("a dotted policy", U(), files({ "work/.agents/orchestration.md": policy })),
  no("a policy that is not UTF-8", U(), files({ "work/AGENTS.md": Uint8Array.from([0xff, 0xfe]) })),
  no("a policy that is a link", U(), {
    files: { "work/real": "x" },
    links: { "work/AGENTS.md": "real" },
  }),
  no("a policy that is a FIFO", U(), { fifos: ["work/AGENTS.md"] }),
  no("a dropped GIT state variable", U(), { env: { GIT_COMMON_DIR: "/nonexistent" } }),
  no("another time zone than this process", ID, { env: { TZ: "Asia/Tokyo" } }),
  ...each(["", "2026-12-21T10:00:00", "2026-12-21", "2026-12-21T10:00:00.5Z", "x"], (now) =>
    no(`--now ${JSON.stringify(now)}`, [...ID, "--now", now]),
  ),
  ...each(
    [
      ["--sessions", "d"],
      ["--since", "2026-01-01T00:00:00Z"],
    ],
    (flags) => no(`unsupported ${flags.join(" ")}`, U(...flags)),
  ),
  ...each([["--repo", "."], ["--help"], ["--run", "x"]], (flags) =>
    no(`unsupported ${flags.join(" ")}`, U(...flags)),
  ),
  ...each([["--map-from", "t3", "x"], ["--idempotency-key", "k"], ["extra"]], (flags) =>
    no(`unsupported ${flags.join(" ")}`, U(...flags)),
  ),
  ...each(["claude", "codex"], (from) =>
    no(`source ${from}`, ["--from", from, "--run-id", "r1", "--role", "reviewer", ...NOW]),
  ),
  no("a bad role", ["--from", "manual", "--run-id", "r1", "--role", "boss", ...NOW]),
  no("non-ASCII run id", ["--from", "manual", "--run-id", "é", "--role", "reviewer", ...NOW]),
  no("non-safe estimate", U("--estimate", "input_tokens=9007199254740993")),
  ...each(URL_REFS, (ref) => no(`URL ref ${JSON.stringify(ref).slice(0, 40)}`, U("--ref", ref))),
  no("a glued URL ref", [...U(), "--ref=https://user:pass@github.com/o/r/pull/1"]),
  no("a ref that looks like a flag", U("--ref", "-x")),
  no("a ref that is not ASCII", U("--ref", "é")),
];
const locked: Case[] = [
  no("an unreadable ledger", U(), { files: { [LEDGER]: row("x") }, modes: { [LEDGER]: 0 } }),
  no("a read-only ledger", U(), { files: { [LEDGER]: row("x") }, modes: { [LEDGER]: 0o444 } }),
  no("an unreadable lock", U(), {
    files: { [LOCK]: "" },
    modes: { [LOCK]: 0 },
  }),
  no("a read-only config directory", U(), { modes: { [CFG.slice(0, -1)]: 0o555 } }),
];

function build(layout: Layout): string {
  const dir = mkdtempSync(join(tmpdir(), "usage-defer-"));
  const where = (path: string): string => {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    return join(dir, path);
  };
  const body: Record<string, string | Uint8Array> = {
    [`${CFG}assets.yaml`]: limits(),
    ...(layout.bare === true ? {} : { [`${STATE}host-id`]: "abc123\n" }),
    ...layout.files,
  };
  mkdirSync(where("work/x"));
  for (const [path, text] of Object.entries(body)) writeFileSync(where(path), text);
  for (const [path, target] of Object.entries(layout.links ?? {})) symlinkSync(target, where(path));
  for (const path of layout.fifos ?? []) assert.equal(spawnSync("mkfifo", [where(path)]).status, 0);
  if (layout.git !== undefined) {
    const repo = join(dir, layout.git);
    const setupEnv: NodeJS.ProcessEnv = {
      ...process.env,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_COUNT: "2",
      GIT_CONFIG_KEY_0: "maintenance.auto",
      GIT_CONFIG_VALUE_0: "false",
      GIT_CONFIG_KEY_1: "gc.auto",
      GIT_CONFIG_VALUE_1: "0",
    };
    delete setupEnv["GIT_DIR"];
    delete setupEnv["GIT_WORK_TREE"];
    delete setupEnv["GIT_COMMON_DIR"];
    delete setupEnv["GIT_INDEX_FILE"];
    assert.equal(
      spawnSync(
        "git",
        ["-c", "maintenance.auto=false", "-c", "gc.auto=0", "init", "-q", "--template=", repo],
        { env: setupEnv },
      ).status,
      0,
    );
    assert.equal(
      spawnSync("git", ["-C", repo, "config", "--local", "maintenance.auto", "false"], {
        env: setupEnv,
      }).status,
      0,
    );
    assert.equal(
      spawnSync("git", ["-C", repo, "config", "--local", "gc.auto", "0"], { env: setupEnv }).status,
      0,
    );
  }
  for (const [path, mode] of Object.entries(layout.modes ?? {})) chmodSync(join(dir, path), mode);
  return dir;
}

function tree(dir: string): string[] {
  const entries = readdirSync(dir, { recursive: true, encoding: "utf8" }).sort();
  return entries.map((name) => {
    const info = lstatSync(join(dir, name));
    const mode = (info.mode & 0o7777).toString(8);
    if (info.isSymbolicLink()) return `${name} -> ${readlinkSync(join(dir, name))}`;
    if (!info.isFile()) return `${name} ${info.isDirectory() ? "dir" : "special"} ${mode}`;
    let bytes = Buffer.alloc(0);
    try {
      bytes = readFileSync(join(dir, name));
    } catch {
      // A mode-000 file: its mode already tells the story.
    }
    return `${name} ${mode} ${createHash("sha256").update(bytes).digest("hex")}`;
  });
}

const fds = (): number => readdirSync("/proc/self/fd").length;
const envOf = (dir: string, extra: Layout["env"] = {}): Record<string, string> =>
  Object.fromEntries(
    Object.entries({ HOME: join(dir, "home"), PATH: process.env.PATH, ...extra }).filter(
      (entry): entry is [string, string] => entry[1] !== undefined,
    ),
  );
const call = (dir: string, args: string[], layout: Layout = {}): OpsCommandResult => {
  const before = fds();
  const ctx = { cwd: join(dir, layout.cwd ?? "work"), env: envOf(dir, layout.env) };
  const got = runOpsCommand("usage", args, ctx);
  assert.equal(fds(), before, "a descriptor leaked");
  return got;
};

for (const [group, cases] of [
  ["deferred", deferred],
  ["locked down", locked],
] as const) {
  for (const spec of cases) {
    await test(`${group}: ${spec.name} defers and writes nothing`, () => {
      if (group === "locked down" && root0) return;
      const dir = build(spec);
      try {
        const before = tree(dir);
        const got = call(
          dir,
          spec.args.map((arg) => arg.replaceAll("%S", dir)),
          spec,
        );
        assert.equal(got.status, "defer", `${spec.args.join(" ")} gave ${JSON.stringify(got)}`);
        assert.deepEqual(tree(dir), before);
      } finally {
        for (const path of Object.keys(spec.modes ?? {})) chmodSync(join(dir, path), 0o755);
        rmSync(dir, { recursive: true, force: true });
      }
    });
  }
}

await test("the lock needs no program from PATH, and a python3 in the working directory never runs", () => {
  const dir = build({});
  const marker = join(dir, "ran");
  for (const place of ["relbin", "."]) {
    mkdirSync(join(dir, "work", place), { recursive: true });
    writeFileSync(join(dir, "work", place, "python3"), `#!/bin/sh\n: > ${marker}\nexit 0\n`, {
      mode: 0o755,
    });
  }
  const home = process.cwd();
  process.chdir(join(dir, "work"));
  try {
    for (const [index, path] of ["relbin", ".", ":/nonexistent", undefined].entries()) {
      const args = ["--from", "manual", "--run-id", `p${index}`, "--role", "reviewer", ...NOW];
      const got = call(dir, args, { env: { PATH: path } });
      assert.ok(got.status === "handled" && got.exitCode === 0, path);
    }
    assert.equal(readFileSync(join(dir, LEDGER), "utf8").split("\n").length, 5);
    assert.throws(() => readFileSync(marker));
  } finally {
    process.chdir(home);
    rmSync(dir, { recursive: true, force: true });
  }
});

await test("descriptors never leak, whatever the ledger is", () => {
  const dir = build({});
  try {
    const open = fds();
    for (const ledger of ["/dev/zero", "work", "missing/x", join(dir, "work/ok.jsonl")])
      for (let round = 0; round < 30; round++) call(dir, U("--ledger", ledger));
    assert.equal(fds(), open);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

type Call = (...args: unknown[]) => unknown;
type Wrap = (original: Call, ...args: unknown[]) => unknown;
function failing<T>(name: "writeSync" | "fsyncSync" | "closeSync", wrap: Wrap, body: () => T): T {
  const host = fs as unknown as Record<string, Call>;
  const original = host[name] as Call;
  mock.method(host, name, (...args: unknown[]) => wrap(original, ...args));
  syncBuiltinESMExports();
  try {
    return body();
  } finally {
    mock.restoreAll();
    syncBuiltinESMExports();
  }
}
const eio = (): never => {
  throw Object.assign(new Error("injected"), { code: "EIO" });
};
const RETRY = "action: restore catalog, plans and ledger access, then retry usage\n";

for (const [label, name, wrap, rowLeft] of [
  ["the first write fails", "writeSync", eio, false],
  ["the sync fails", "fsyncSync", eio, true],
] as const) {
  await test(`${label}: a failure after the first byte is loud and final, never a defer`, () => {
    const dir = build({});
    try {
      const got = failing(name, wrap, () => call(dir, U()));
      assert.ok(
        got.status === "handled" &&
          got.exitCode === 1 &&
          got.stdout === RETRY &&
          got.stderr.includes("EIO"),
      );
      assert.equal(readFileSync(join(dir, LEDGER), "utf8") !== "", rowLeft);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
}

await test("a write that stores nothing is named in the error, not unknown", () => {
  const dir = build({});
  try {
    const got = failing(
      "writeSync",
      () => 0,
      () => call(dir, U()),
    );
    assert.ok(
      got.status === "handled" &&
        got.exitCode === 1 &&
        got.stdout === RETRY &&
        got.stderr.includes("(short write)") &&
        !got.stderr.includes("unknown"),
    );
    assert.equal(readFileSync(join(dir, LEDGER), "utf8"), "");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

await test("orch.py itself strips or rejects the URL refs the port leaves to it", () => {
  const oracle = process.env.ORCH_BIN ?? "";
  const [file, ...lead] =
    oracle === ""
      ? [
          "python3",
          new URL("../../../../skills/agent-orchestration/scripts/orch.py", import.meta.url)
            .pathname,
        ]
      : [oracle];
  for (const [ref, code] of [
    ["https://user:s3cr3tpw@github.com/o/r/pull/1", 0],
    ["https://example.com/item?access_token=s3cr3ttok", 0],
    ["https://[bad/pull/1", 2],
  ] as const) {
    const dir = build({});
    try {
      const out = spawnSync(file, [...lead, "usage", ...U("--ref", ref)], {
        cwd: join(dir, "work"),
        env: { ...envOf(dir), PYTHONDONTWRITEBYTECODE: "1" },
        encoding: "utf8",
      });
      assert.equal(out.status, code, ref);
      if (code === 2)
        assert.deepEqual(
          tree(dir).filter((line) => line.startsWith("home/.config/agent-orchestration/ledger")),
          [],
        );
      else {
        assert.ok(out.stderr.includes("advisory: removed URL credentials"), out.stderr);
        const text = readFileSync(join(dir, LEDGER), "utf8");
        assert.ok(!text.includes("s3cr3t"), text);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

await test("short writes are completed and the row is whole", () => {
  const dir = build({});
  try {
    const got = failing(
      "writeSync",
      (original, ...args) => original(args[0], args[1], args[2], 1),
      () => call(dir, U()),
    );
    assert.deepEqual(got, {
      status: "handled",
      exitCode: 0,
      stdout: "ok: usage recorded\n",
      stderr: "",
    });
    const text = readFileSync(join(dir, LEDGER), "utf8");
    assert.ok(
      text.startsWith('{"event":"usage"') && text.endsWith('"}\n') && text.split("\n").length === 2,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

await test("a close that fails after the row is on disk does not undo it", () => {
  const dir = build({});
  try {
    let wrote = false;
    const got = failing(
      "writeSync",
      (original, ...args) => {
        wrote = true;
        return original(...args);
      },
      () =>
        failing(
          "closeSync",
          (original, ...args) => {
            original(...args);
            return wrote ? eio() : undefined;
          },
          () => call(dir, U()),
        ),
    );
    assert.deepEqual(got, {
      status: "handled",
      exitCode: 0,
      stdout: "ok: usage recorded\n",
      stderr: "",
    });
    assert.equal(readFileSync(join(dir, LEDGER), "utf8").split("\n").length, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

await test("the code opens each path once and never stats it first", () => {
  const source = (file: string): string => readFileSync(new URL(file, import.meta.url), "utf8");
  for (const file of ["usage.ts", "usage-store.ts"]) assert.doesNotMatch(source(file), SYNC, file);
  const store = source("usage-store.ts");
  assert.ok(store.includes("O_NOFOLLOW | O_NONBLOCK") && store.includes("fsyncSync(fd)"));
});

await test("build git setup isolates maintenance.auto and gc.auto from parent GIT_DIR", () => {
  const cleanEnv: NodeJS.ProcessEnv = {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    LANG: "C.UTF-8",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
  };
  const decoy = mkdtempSync(join(tmpdir(), "usage-defer-decoy-"));
  const savedGitDir = process.env["GIT_DIR"];
  let dir = "";
  try {
    assert.equal(spawnSync("git", ["init", "-q", decoy], { env: cleanEnv }).status, 0);
    process.env["GIT_DIR"] = join(decoy, ".git");
    dir = build({ git: "work" });
    for (const [setting, expected] of [
      ["maintenance.auto", "false"],
      ["gc.auto", "0"],
    ] as const) {
      const decoyCfg = spawnSync("git", ["-C", decoy, "config", "--local", "--get", setting], {
        env: cleanEnv,
        encoding: "utf8",
      });
      assert.notEqual(decoyCfg.status, 0, `decoy ${setting} must not be modified`);
      const fixtureCfg = spawnSync(
        "git",
        ["-C", join(dir, "work"), "config", "--local", "--get", setting],
        { env: cleanEnv, encoding: "utf8" },
      );
      assert.equal(fixtureCfg.status, 0, fixtureCfg.stderr);
      assert.equal(fixtureCfg.stdout.trim(), expected, `fixture ${setting}`);
    }
  } finally {
    if (savedGitDir === undefined) delete process.env["GIT_DIR"];
    else process.env["GIT_DIR"] = savedGitDir;
    if (dir !== "") rmSync(dir, { recursive: true, force: true });
    rmSync(decoy, { recursive: true, force: true });
  }
});
