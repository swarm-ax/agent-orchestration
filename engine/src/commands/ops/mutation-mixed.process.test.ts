import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { mock } from "node:test";

import {
  comparable,
  guardDefer,
  holdFile,
  putFile,
} from "../../../tooling/test-fixtures/lock-files.fixture.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { runOpsCommand, type OpsCommandResult } from "./entry.ts";

const root = new URL("../../../../", import.meta.url).pathname;
const scripts = join(root, "skills/agent-orchestration/scripts");
const entry = new URL("./entry.ts", import.meta.url).href;
const sha = (text: string): string => createHash("sha256").update(text).digest("hex");
const STEM = sha("ci").slice(0, 32);
const TURNS = ".config/agent-orchestration/operator-turns";
const R = ["--resource", "ci"];
const PRINTED = pythonRegex(String.raw`^token: (\S+)$`, "m");
const MINTED = pythonRegex(String.raw`^[A-Za-z0-9_-]{32}\Z`);
const CLOCK = pythonRegex(String.raw`\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d`);
const REFUSED = pythonRegex(String.raw`^refused: held by p\d for race until `);
const FAILED = pythonRegex(
  String.raw`^error: the turn files may have changed, but writing them failed \(EACCES\)\naction: `,
);

type Done = { exitCode: number; stdout: string; stderr: string };

// Each child loads everything, says it is ready, and waits for one byte, so every acquire starts at once.
const PORT_CHILD = `
const [entry, cwd, home, ...args] = process.argv.slice(1);
const { runOpsCommand } = await import(entry);
process.stdout.write("ready\\n");
// Wait via the stream API so a non-blocking fd 0 (left by any transitive node:process import) cannot EAGAIN.
await new Promise((resolve) => {
  const done = () => {
    process.stdin.off("data", done);
    process.stdin.off("end", done);
    process.stdin.pause();
    process.stdin.unref();
    resolve();
  };
  process.stdin.once("data", done);
  process.stdin.once("end", done);
});
const out = runOpsCommand("operator-turn", args, { cwd, env: { HOME: home, PATH: process.env.PATH, TZ: process.env.TZ } });
process.stdout.write(JSON.stringify(out));
`;
const PYTHON_CHILD = `
import sys
sys.path.insert(0, sys.argv[1]); sys.dont_write_bytecode = True
import orch
args = sys.argv[2:]
print("ready", flush=True)
sys.stdin.readline()
sys.argv = ["orch.py", *args]
sys.exit(orch.main())
`;

function launch(
  kind: "port" | "python",
  home: string,
  args: string[],
): { child: ChildProcessWithoutNullStreams; done: Promise<Done> } {
  const cwd = home;
  const child =
    kind === "port"
      ? spawn(process.execPath, [
          "--input-type=module",
          "-e",
          PORT_CHILD,
          entry,
          cwd,
          home,
          ...args,
        ])
      : spawn("python3", ["-c", PYTHON_CHILD, scripts, "operator-turn", ...args], {
          cwd,
          env: { HOME: home, PATH: process.env.PATH ?? "", PYTHONDONTWRITEBYTECODE: "1" },
        });
  let out = "";
  let err = "";
  child.stdout.on("data", (chunk: Buffer) => (out += chunk.toString()));
  child.stderr.on("data", (chunk: Buffer) => (err += chunk.toString()));
  const done = new Promise<Done>((resolve) =>
    child.on("close", (code) => {
      const body = out.startsWith("ready\n") ? out.slice("ready\n".length) : out;
      if (kind === "python") return resolve({ exitCode: code ?? -1, stdout: body, stderr: err });
      const parsed = JSON.parse(body) as OpsCommandResult;
      assert.equal(parsed.status, "handled", `the port deferred: ${body} ${err}`);
      resolve({ exitCode: parsed.exitCode, stdout: parsed.stdout, stderr: parsed.stderr + err });
    }),
  );
  return { child, done };
}

async function race(kinds: ("port" | "python")[], home: string): Promise<Done[]> {
  const runs = kinds.map((kind, index) =>
    launch(kind, home, ["acquire", ...R, "--owner", `p${index}`, "--operation", "race"]),
  );
  await Promise.all(
    runs.map(
      ({ child }) =>
        new Promise<void>((ready) => {
          const watch = (chunk: Buffer): void => {
            if (!chunk.toString().includes("ready")) return;
            child.stdout.off("data", watch);
            ready();
          };
          child.stdout.on("data", watch);
        }),
    ),
  );
  for (const { child } of runs) child.stdin.write("go\n");
  return Promise.all(runs.map(({ done }) => done));
}

const zone = (): Record<string, string> =>
  process.env.TZ === undefined ? {} : { TZ: process.env.TZ };

function python(home: string, args: string[]): Done {
  const out = spawnSync("python3", [join(scripts, "orch.py"), "operator-turn", ...args], {
    cwd: home,
    env: { HOME: home, PATH: process.env.PATH ?? "", PYTHONDONTWRITEBYTECODE: "1", ...zone() },
    encoding: "utf8",
  });
  return { exitCode: out.status ?? -1, stdout: out.stdout, stderr: out.stderr };
}

function port(home: string, args: string[], token?: string): OpsCommandResult {
  const env = { HOME: home, PATH: process.env.PATH ?? "", ...zone() };
  const hook = token === undefined ? {} : { token: () => token };
  return guardDefer(["operator-turn", ...args], () =>
    runOpsCommand("operator-turn", args, { cwd: home, env, ...hook }),
  );
}

const turns = (home: string): string => join(home, TURNS);
const events = (home: string): string[] =>
  readFileSync(join(turns(home), `${STEM}.audit.jsonl`), "utf8")
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => (JSON.parse(line) as { event: string }).event);

await test("only one of eight racing acquires, Python and port mixed, wins the turn", async () => {
  for (let round = 0; round < 5; round++) {
    const home = mkdtempSync(join(tmpdir(), "ops-race-"));
    try {
      const kinds = (round % 2 === 0 ? ["port", "python"] : ["python", "port"]).flatMap((kind) =>
        Array<"port" | "python">(4).fill(kind as "port"),
      );
      const results = await race(kinds, home);
      const winners = results.flatMap((result, index) => (result.exitCode === 0 ? [index] : []));
      assert.equal(winners.length, 1, JSON.stringify(results));
      for (const [index, result] of results.entries()) {
        if (index === winners[0]) continue;
        assert.equal(result.exitCode, 3, JSON.stringify(result));
        assert.match(result.stdout, REFUSED);
        assert.equal(result.stderr, "");
      }
      const winner = results[winners[0] ?? 0];
      const token = PRINTED.exec(winner?.stdout ?? "")?.[1] ?? "";
      assert.match(token, MINTED);
      const lease = JSON.parse(readFileSync(join(turns(home), `${STEM}.json`), "utf8")) as Record<
        string,
        string
      >;
      assert.equal(lease.token_sha256, sha(token));
      assert.equal(lease.owner, `p${winners[0]}`);
      assert.deepEqual(events(home), ["acquire"]);
      assert.deepEqual(readdirSync(turns(home)).sort(), [
        `${STEM}.audit.jsonl`,
        `${STEM}.json`,
        `${STEM}.json.lock.sqlite`,
      ]);
      writeFileSync(join(home, "tok"), token);
      assert.equal(python(home, ["verify", ...R, "--token-file", "tok"]).exitCode, 0);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  }
});

await test("the lease passes between Python and the port without losing a step", () => {
  const home = mkdtempSync(join(tmpdir(), "ops-mixed-"));
  try {
    const first = python(home, ["acquire", ...R, "--owner", "py", "--operation", "x"]);
    const token = PRINTED.exec(first.stdout)?.[1] ?? "";
    writeFileSync(join(home, "tok"), token);
    const tok = ["--token-file", "tok"];
    const renewed = port(home, ["renew", ...R, ...tok, "--ttl-seconds", "300"]);
    assert.ok(
      renewed.status === "handled" && renewed.exitCode === 0 && !renewed.stdout.includes(token),
    );
    assert.equal(python(home, ["verify", ...R, ...tok]).exitCode, 0);
    const busy = port(home, ["acquire", ...R, "--owner", "ts", "--operation", "y"]);
    assert.ok(
      busy.status === "handled" &&
        busy.exitCode === 3 &&
        busy.stdout.startsWith("refused: held by py"),
    );
    const released = port(home, ["release", ...R, ...tok, "--outcome", "aborted"]);
    assert.ok(released.status === "handled" && released.exitCode === 0);
    assert.equal(python(home, ["verify", ...R, ...tok]).exitCode, 3);
    const second = port(home, ["acquire", ...R, "--owner", "ts", "--operation", "y"]);
    assert.ok(second.status === "handled" && second.exitCode === 0);
    assert.equal(python(home, ["break", ...R, "--reason", "done"]).exitCode, 0);
    assert.deepEqual(events(home), ["acquire", "renew", "release", "acquire", "break"]);
    assert.ok(!readdirSync(turns(home)).some((name) => name.startsWith(".orch-")));
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

const TOKEN = "tok_en-Secret0123456789abcdef";
const NOW = ["--now", "2026-12-21T10:00:00+01:00"];
const lease = JSON.stringify({
  owner: "o",
  operation: "x",
  fingerprint: null,
  token_sha256: sha(TOKEN),
  acquired_at: "2026-12-21T09:55:00+01:00",
  expires_at: "2999-01-01T00:00:00+00:00",
});

/** A state directory that keeps its files but no longer lets anyone add or remove one. */
function frozen(): string {
  const home = mkdtempSync(join(tmpdir(), "ops-frozen-"));
  mkdirSync(turns(home), { recursive: true });
  for (const [name, body] of [
    [`${STEM}.json`, lease + "\n"],
    [`${STEM}.json.lock.sqlite`, ""],
    [`${STEM}.audit.jsonl`, ""],
  ] as const)
    putFile(join(turns(home), name), body);
  chmodSync(turns(home), 0o500);
  return home;
}

const tree = (home: string): string[] =>
  readdirSync(turns(home)).map(
    (name) =>
      `${name} ${JSON.stringify(comparable(name, readFileSync(join(turns(home), name), "utf8")))}`,
  );

for (const [name, args] of [
  ["release", ["release", ...R, "--token", TOKEN, ...NOW]],
  ["break", ["break", ...R, "--reason", "r", ...NOW]],
  [
    "acquire",
    ["acquire", ...R, "--owner", "me", "--operation", "x", "--now", "2999-02-01T00:00:00+00:00"],
  ],
  ["renew", ["renew", ...R, "--token", TOKEN, ...NOW]],
] as const) {
  await test(`a ${name} that fails once it started reports the failure instead of deferring`, () => {
    // Permissions do not bind root, so a frozen directory only stops ordinary users.
    if (process.getuid?.() === 0) return;
    const [mine, theirs] = [frozen(), frozen()];
    try {
      const expected = python(theirs, [...args]);
      assert.equal(expected.exitCode, 1, "Python fails here too");
      const got = port(mine, [...args]);
      assert.ok(got.status === "handled", `the port must not defer: ${JSON.stringify(got)}`);
      assert.equal(got.exitCode, 1);
      assert.match(got.stdout, FAILED);
      assert.ok(!JSON.stringify(got).includes(TOKEN));
      assert.deepEqual(tree(mine), tree(theirs));
    } finally {
      for (const home of [mine, theirs]) {
        chmodSync(turns(home), 0o700);
        rmSync(home, { recursive: true, force: true });
      }
    }
  });
}

await test("a time zone decides the offset and the port agrees with Python", () => {
  const stripped = (text: string): string => text.split(CLOCK).join("<T>");
  const kept = process.env.TZ;
  try {
    for (const name of ["UTC", "Asia/Kolkata", "America/St_Johns", "Pacific/Kiritimati"]) {
      process.env.TZ = name;
      const [theirs, mine] = [
        mkdtempSync(join(tmpdir(), "ops-zone-")),
        mkdtempSync(join(tmpdir(), "ops-zone-")),
      ];
      try {
        const args = ["acquire", ...R, "--owner", "me", "--operation", "x"];
        const expected = python(theirs, args);
        const got = port(mine, args, PRINTED.exec(expected.stdout)?.[1]);
        assert.ok(got.status === "handled");
        assert.equal(stripped(got.stdout), stripped(expected.stdout), name);
        for (const file of [`${STEM}.json`, `${STEM}.audit.jsonl`]) {
          const [one, two] = [theirs, mine].map((home) =>
            readFileSync(join(turns(home), file), "utf8"),
          );
          assert.equal(stripped(two ?? ""), stripped(one ?? ""), `${name} ${file}`);
        }
      } finally {
        for (const home of [theirs, mine]) rmSync(home, { recursive: true, force: true });
      }
    }
  } finally {
    if (kept === undefined) delete process.env.TZ;
    else process.env.TZ = kept;
  }
});

await test("a token minted by the port is a real acquire token for Python", () => {
  const home = mkdtempSync(join(tmpdir(), "ops-minted-"));
  try {
    const got = port(home, ["acquire", ...R, "--owner", "me", "--operation", "x"]);
    assert.ok(got.status === "handled" && got.exitCode === 0);
    const token = PRINTED.exec(got.stdout)?.[1] ?? "";
    assert.match(token, MINTED);
    const saved = readFileSync(join(turns(home), `${STEM}.json`), "utf8");
    assert.ok(saved.includes(sha(token)) && !saved.includes(token));
    writeFileSync(join(home, "tok"), token);
    for (const verb of ["verify", "renew", "release"])
      assert.equal(python(home, [verb, ...R, "--token-file", "tok"]).exitCode, 0, verb);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

await test("no descriptor leaks on any path", () => {
  const open = (): number => readdirSync("/proc/self/fd").length;
  const [good, bad] = [
    mkdtempSync(join(tmpdir(), "ops-fd-")),
    mkdtempSync(join(tmpdir(), "ops-fd-")),
  ];
  mkdirSync(turns(bad), { recursive: true });
  symlinkSync("elsewhere", join(turns(bad), `${STEM}.json.lock.sqlite`));
  writeFileSync(join(good, "tok"), "tok_en-Secret0123456789abcdef");
  const tok = ["--token-file", "tok", "--now", "2026-12-21T10:00:00+01:00"];
  const steps = [
    ["acquire", ...R, "--owner", "me", "--operation", "x", ...tok.slice(2)],
    ["renew", ...R, ...tok],
    ["acquire", ...R, "--owner", "me", "--operation", "x", ...tok.slice(2)],
    ["release", ...R, ...tok],
    ["release", ...R, ...tok],
    ["break", ...R, "--reason", "r"],
    ["break", ...R, "--reason", "r", ...tok.slice(2)],
  ];
  try {
    const before = open();
    for (let round = 0; round < 25; round++) {
      for (const args of steps) {
        port(good, args, "tok_en-Secret0123456789abcdef");
        port(bad, args);
      }
    }
    assert.equal(open(), before);
    const state = port(good, ["status", ...R]);
    assert.ok(state.status === "handled" && state.stdout.includes("state: free"));
  } finally {
    for (const home of [good, bad]) rmSync(home, { recursive: true, force: true });
  }
});

await test("a turn lock that stays busy is refused as Python refuses it, without a second wait", () => {
  const home = mkdtempSync(join(tmpdir(), "ops-busy-"));
  const code = `import sys
sys.path.insert(0, sys.argv[1]); sys.dont_write_bytecode = True
import orch
orch._ledger._LOCK_DB_TIMEOUT_SECONDS = 0.05
sys.argv = ["orch.py", *sys.argv[2:]]
sys.exit(orch.main())`;
  const acquire = ["acquire", ...R, "--owner", "me", "--operation", "x"];
  const env = { HOME: home, PATH: process.env.PATH ?? "", ...zone() };
  let clock = 0;
  try {
    for (const [dir, flags, status] of [
      [turns(home), [], "handled"],
      [join(home, "d".repeat(150)), ["--state-dir", join(home, "d".repeat(150))], "handled"],
      [join(home, "rel"), ["--state-dir", "rel"], "defer"],
    ] as const) {
      mkdirSync(dir, { recursive: true });
      const release = holdFile(join(dir, `${STEM}.json.lock.sqlite`));
      mock.method(performance, "now", () => (clock += 1000));
      try {
        const got = port(home, [...acquire, ...flags]);
        assert.equal(got.status, status, JSON.stringify(got));
        const theirs = ["-c", code, scripts, "operator-turn", ...acquire, ...flags];
        const out = spawnSync("python3", theirs, { cwd: home, env, encoding: "utf8" });
        assert.equal(out.status, 3, out.stderr);
        if (got.status === "handled")
          assert.deepEqual([got.exitCode, got.stdout, got.stderr], [3, out.stdout, out.stderr]);
      } finally {
        mock.restoreAll();
        release();
      }
      assert.deepEqual(readdirSync(dir), [`${STEM}.json.lock.sqlite`]);
    }
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
