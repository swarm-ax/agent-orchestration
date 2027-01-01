import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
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
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";

import { PROCESS_HANG_TIMEOUT_MS } from "../../../tooling/process-timeout.fixture.ts";
import {
  comparable,
  guardDefer,
  putFile,
} from "../../../tooling/test-fixtures/lock-files.fixture.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { runOpsCommand, type OpsCommandResult } from "./entry.ts";

const root = new URL("../../../../", import.meta.url).pathname;
const oracle = process.env.ORCH_BIN ?? "";
const orch =
  oracle !== ""
    ? { file: oracle, lead: [] as string[] }
    : { file: "python3", lead: [join(root, "skills/agent-orchestration/scripts/orch.py")] };

type Layout = {
  files?: Record<string, string>;
  links?: Record<string, string>;
  fifos?: string[];
  modes?: Record<string, number>;
};
type Scenario = Layout & {
  name: string;
  steps: string[][];
  umask?: number;
  env?: Record<string, string>;
  /** The port must defer every step and leave the sandbox as it was. */
  defers?: boolean;
  needsUser?: boolean;
};

const TOKEN = "tok_en-Secret0123456789abcdef";
const PRINTED = pythonRegex(String.raw`(?:^token: |"token":")([A-Za-z0-9_-]+)`, "m");
const MINTED = pythonRegex(String.raw`^[A-Za-z0-9_-]{32}\Z`);
const TIMING = pythonRegex(String.raw`\btimingSafeEqual\(`);
const SYNC = pythonRegex(String.raw`\b(?:l?statSync|existsSync|accessSync)\(`);
const PAST = "2001-01-01T00:00:00+00:00";
const sha = (text: string): string => createHash("sha256").update(text).digest("hex");
const TURNS = "home/.config/agent-orchestration/operator-turns/";
const STEM = sha("ci-runners").slice(0, 32);
const STATE = `${TURNS}${STEM}.json`;
const R = ["--resource", "ci-runners"];
const NOW = ["--now", "2026-12-21T10:00:00+01:00"];
const LATER = ["--now", "2026-12-21T10:05:00+01:00"];
const ACQ = ["acquire", ...R, "--owner", "me", "--operation", "restart pool", ...NOW];
const lease = (over: Record<string, unknown> = {}): string =>
  JSON.stringify({
    owner: "thread-1",
    operation: "restart pool",
    fingerprint: null,
    token_sha256: sha(TOKEN),
    acquired_at: "2026-01-01T00:00:00+00:00",
    expires_at: "2999-01-01T00:00:00+00:00",
    ...over,
  }) + "\n";
const held = (over: Record<string, unknown> = {}): Layout => ({ files: { [STATE]: lease(over) } });
const withLock: Layout = { files: { [`${STATE}.lock.sqlite`]: "" } };
const keep = (...parts: Layout[]): Layout => ({
  files: Object.assign({}, ...parts.map((part) => part.files ?? {})) as Record<string, string>,
  links: Object.assign({}, ...parts.map((part) => part.links ?? {})) as Record<string, string>,
  fifos: parts.flatMap((part) => part.fifos ?? []),
  modes: Object.assign({}, ...parts.map((part) => part.modes ?? {})) as Record<string, number>,
});
const rel = (verb: string, ...rest: string[]): string[] => [
  verb,
  ...R,
  "--token-file",
  "%F",
  ...(rest.includes("--now") ? [] : NOW),
  ...rest,
];

const scenarios: Scenario[] = [
  { name: "acquire on a fresh home", steps: [ACQ] },
  { name: "acquire under umask 077", umask: 0o077, steps: [ACQ] },
  { name: "acquire under umask 000", umask: 0, steps: [ACQ] },
  {
    name: "acquire with fingerprint and ttl",
    steps: [[...ACQ, "--fingerprint", "fp 1", "--ttl-seconds", "60", "--full"]],
  },
  {
    name: "acquire for a day, Z time",
    steps: [[...ACQ.slice(0, -2), "--now", "2026-12-21T10:00:00Z", "--ttl-seconds", "86400"]],
  },
  {
    name: "acquire with a negative offset",
    steps: [[...ACQ.slice(0, -2), "--now", "2026-12-21T10:00:00-05:30"]],
  },
  {
    name: "acquire in a deep state directory",
    umask: 0o027,
    steps: [[...ACQ, "--state-dir", "a/b/state"]],
  },
  { name: "acquire next to a given assets file", steps: [[...ACQ, "--assets", "cfg/assets.yaml"]] },
  {
    name: "acquire ignores a broken assets file",
    files: { "home/.config/agent-orchestration/assets.yaml": "a: [oops\n\tx" },
    steps: [ACQ],
  },
  {
    name: "acquire into an existing directory keeps its mode",
    files: { [`${TURNS}other`]: "x" },
    steps: [ACQ],
  },
  {
    name: "acquire twice, same owner",
    steps: [ACQ, ACQ],
  },
  { name: "acquire over another owner", ...held(), steps: [ACQ] },
  { name: "acquire after expiry recovers the lease", ...held({ expires_at: PAST }), steps: [ACQ] },
  { name: "acquire over an unreadable lease", ...held({ owner: 7 }), steps: [ACQ] },
  {
    name: "acquire usage errors write nothing",
    steps: [
      ["acquire", ...R],
      ["acquire", ...R, "--owner", "me"],
      ["acquire", ...R, "--owner", "   ", "--operation", "x"],
      ["acquire", ...R, "--owner", "a\tb", "--operation", "x"],
      ["acquire", ...R, "--owner", "me", "--operation", "x".repeat(201)],
      [...ACQ, "--fingerprint", " "],
      [...ACQ, "--ttl-seconds", "0"],
      [...ACQ, "--ttl-seconds", "86401"],
      [...ACQ, "--ttl-seconds", "9".repeat(40)],
    ],
  },
  { name: "renew", steps: [ACQ, rel("renew", "--ttl-seconds", "120", ...LATER)] },
  {
    name: "renew with the default ttl",
    steps: [ACQ, rel("renew", ...LATER), rel("renew", ...LATER)],
  },
  {
    name: "renew keeps a lease without a fingerprint",
    ...held({ fingerprint: undefined }),
    steps: [["renew", ...R, "--token", TOKEN, ...NOW]],
  },
  {
    name: "renew through a token file",
    ...keep(held({ fingerprint: "f1" }), { files: { "work/tok": ` ${TOKEN}\n` } }),
    steps: [["renew", ...R, "--token-file", "tok", ...LATER]],
  },
  {
    name: "renew rejects a wrong token of the same length",
    ...held(),
    steps: [["renew", ...R, "--token", "z".repeat(TOKEN.length)]],
  },
  {
    name: "renew an expired lease",
    ...held({ expires_at: PAST }),
    steps: [["renew", ...R, "--token", TOKEN]],
  },
  {
    name: "renew without a lease still takes the lock",
    steps: [["renew", ...R, "--token", TOKEN]],
  },
  {
    name: "renew usage errors",
    ...held(),
    steps: [
      ["renew", ...R],
      ["renew", ...R, "--token", TOKEN, "--ttl-seconds", "0"],
      ["renew", ...R, "--token", TOKEN, "--token-file", "x"],
      ["renew", ...R, "--token-file", "/dev/zero"],
      ["renew", ...R, "--token-file", "."],
    ],
  },
  ...(["ok", "failed", "aborted"] as const).map((outcome) => ({
    name: `release as ${outcome}`,
    steps: [ACQ, rel("release", "--outcome", outcome, ...LATER)],
  })),
  {
    name: "release without --outcome, twice",
    steps: [ACQ, rel("release", ...NOW), rel("release")],
  },
  {
    name: "release records fingerprint drift",
    steps: [[...ACQ, "--fingerprint", "f1"], rel("release", "--fingerprint", "f2", ...LATER)],
  },
  {
    name: "release with a matching fingerprint",
    steps: [[...ACQ, "--fingerprint", "f1"], rel("release", "--fingerprint", "f1")],
  },
  {
    name: "release with a wrong token",
    ...held(),
    steps: [["release", ...R, "--token", "z".repeat(29)]],
  },
  {
    name: "release an expired lease",
    ...held({ expires_at: PAST }),
    steps: [["release", ...R, "--token", TOKEN]],
  },
  { name: "release without a lease", steps: [["release", ...R, "--token", TOKEN]] },
  { name: "acquire, release, acquire, release", steps: [ACQ, rel("release"), ACQ, rel("release")] },
  { name: "break a held lease", ...held(), steps: [["break", ...R, "--reason", "gone", ...NOW]] },
  {
    name: "break with an actor",
    ...held({ fingerprint: "f1" }),
    steps: [["break", ...R, "--reason", "r", "--actor", "ops", ...NOW]],
  },
  {
    name: "break an expired lease",
    ...held({ expires_at: PAST }),
    steps: [["break", ...R, "--reason", "r", ...NOW]],
  },
  {
    name: "break an unreadable lease",
    ...held({ owner: 7 }),
    steps: [["break", ...R, "--reason", "r", ...NOW]],
  },
  {
    name: "break a lease with a broken digest",
    ...held({ token_sha256: "nope" }),
    steps: [["break", ...R, "--reason", "r", ...NOW]],
  },
  { name: "break when nothing is held", steps: [["break", ...R, "--reason", "r"]] },
  {
    name: "break usage errors",
    ...held(),
    steps: [
      ["break", ...R],
      ["break", ...R, "--reason", " "],
      ["break", ...R, "--reason", "r", "--actor", "\t"],
    ],
  },
  {
    name: "break, then acquire again",
    steps: [ACQ, ["break", ...R, "--reason", "r", ...LATER], ACQ],
  },
  {
    name: "a whole lease cycle as JSON",
    steps: [
      [...ACQ, "--json"],
      [...ACQ, "--json"],
      rel("verify", "--json"),
      rel("renew", "--json", ...LATER),
      rel("release", "--fingerprint", "f2", "--json", ...LATER),
      ["renew", ...R, "--token", TOKEN, "--json"],
      ["release", ...R, "--json"],
    ],
  },
  { name: "break free as JSON", steps: [["break", ...R, "--reason", "r", "--json"]] },
  { name: "break as JSON", ...held(), steps: [["break", ...R, "--reason", "r", "--json", ...NOW]] },
  {
    name: "break an unreadable lease as JSON",
    ...held({ owner: 7 }),
    steps: [["break", ...R, "--reason", "r", "--json", ...NOW]],
  },
  {
    name: "a whole lease cycle",
    steps: [
      ACQ,
      ["status", ...R, ...NOW],
      rel("verify", ...NOW),
      rel("renew", ...LATER),
      rel("verify", ...LATER),
      rel("release", ...LATER),
      ["status", ...R, ...LATER],
    ],
  },
];

const exotic = (...rest: string[]): string[] => [...ACQ, ...rest];
const defers: Scenario[] = [
  { name: "a symlinked lock", links: { [`${STATE}.lock.sqlite`]: "elsewhere" }, steps: [ACQ] },
  {
    name: "a symlinked lease",
    ...keep(withLock, { links: { [STATE]: "elsewhere" } }),
    steps: [ACQ, ["release", ...R, "--token", TOKEN]],
  },
  {
    name: "a symlinked audit log",
    ...keep(withLock, { links: { [`${TURNS}${STEM}.audit.jsonl`]: "x" } }),
    steps: [ACQ],
  },
  {
    name: "a symlinked state directory",
    files: { "work/real/x": "" },
    links: { [TURNS.slice(0, -1)]: "../../../work/real" },
    steps: [ACQ],
  },
  { name: "a FIFO lock", fifos: [`${STATE}.lock.sqlite`], steps: [ACQ] },
  {
    name: "a FIFO lease",
    ...keep(withLock, { fifos: [STATE] }),
    steps: [ACQ, ["break", ...R, "--reason", "r"]],
  },
  {
    name: "a FIFO audit log",
    ...keep(withLock, { fifos: [`${TURNS}${STEM}.audit.jsonl`] }),
    steps: [ACQ],
  },
  {
    name: "a lease that is a directory",
    ...keep(withLock, { files: { [`${STATE}/x`]: "" } }),
    steps: [ACQ],
  },
  {
    name: "a state directory that is a file",
    files: { "work/plain": "f" },
    steps: [[...ACQ, "--state-dir", "plain/inner"]],
  },
  {
    name: "an invalid lease",
    ...keep(withLock, { files: { [STATE]: "{nope" } }),
    steps: [ACQ, ["break", ...R, "--reason", "r"]],
  },
  { name: "a non-ASCII lease", ...keep(withLock, held({ owner: "Zoë" })), steps: [ACQ] },
  {
    name: "a huge lease",
    ...keep(withLock, { files: { [STATE]: "x".repeat(70000) } }),
    steps: [ACQ],
  },
  {
    name: "a lease with fields the port would drop",
    ...keep(withLock, held({ extra: [1.5e300] })),
    steps: [["renew", ...R, "--token", TOKEN]],
  },
  {
    name: "an impossible expiry",
    ...keep(withLock, held({ expires_at: "2999-02-30T00:00:00+00:00" })),
    steps: [ACQ],
  },
  { name: "a NUL in the owner", steps: [exotic().map((arg) => (arg === "me" ? "m\0e" : arg))] },
  { name: "a NUL in the state directory", steps: [exotic("--state-dir", "a\0b")] },
  { name: "--idempotency-key", steps: [exotic("--idempotency-key", "k")] },
  { name: "--help", steps: [exotic("--help")] },
  { name: "an abbreviated flag", steps: [exotic("--fingerp", "x")] },
  { name: "a repeated flag", steps: [exotic("--owner", "you")] },
  {
    name: "an owner that looks like a flag",
    steps: [["acquire", ...R, "--owner", "-x", "--operation", "y"]],
  },
  ...["+5", "1_0", "abc", " 5", "5.0"].map((ttl) => ({
    name: `ttl ${JSON.stringify(ttl)}`,
    steps: [exotic("--ttl-seconds", ttl)],
  })),
  ...[
    "2026-12-21T10:00:00",
    "2026-12-21 10:00:00+00:00",
    "2026-12-21T10:00:00.5Z",
    "2026-12-21T10:00:00z",
    "2026-12-21",
    "nonsense",
    "2026-02-30T10:00:00Z",
  ].map((now) => ({
    name: `--now ${JSON.stringify(now)}`,
    steps: [[...ACQ.slice(0, -2), "--now", now]],
  })),
  {
    name: "an unknown outcome",
    ...held(),
    steps: [["release", ...R, "--token", TOKEN, "--outcome", "bogus"]],
  },
  {
    name: "a time zone this process does not use",
    ...withLock,
    env: { TZ: "Asia/Tokyo" },
    steps: [ACQ.slice(0, -2)],
  },
];
const locked: Scenario[] = [
  {
    name: "an unreadable lock",
    ...keep(withLock, { modes: { [`${STATE}.lock.sqlite`]: 0 } }),
    steps: [ACQ],
  },
  {
    name: "an unreadable lease",
    ...keep(withLock, held(), { modes: { [STATE]: 0 } }),
    steps: [ACQ],
  },
  {
    name: "an unwritable audit log",
    ...keep(withLock, {
      files: { [`${TURNS}${STEM}.audit.jsonl`]: "" },
      modes: { [`${TURNS}${STEM}.audit.jsonl`]: 0o400 },
    }),
    steps: [ACQ],
  },
  {
    name: "an unreadable state directory",
    ...keep(withLock, { modes: { [TURNS.slice(0, -1)]: 0 } }),
    steps: [ACQ],
  },
];

function sandbox(layout: Layout): string {
  const dir = mkdtempSync(join(tmpdir(), "ops-mutation-"));
  for (const name of ["work", "home"]) mkdirSync(join(dir, name), { recursive: true });
  const put = (path: string, make: (full: string) => void): void => {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    make(join(dir, path));
  };
  for (const [path, body] of Object.entries(layout.files ?? {}))
    put(path, (full) => putFile(full, body));
  for (const [path, to] of Object.entries(layout.links ?? {}))
    put(path, (full) => symlinkSync(to, full));
  for (const path of layout.fifos ?? [])
    put(path, (full) => assert.equal(spawnSync("mkfifo", [full]).status, 0));
  for (const [path, mode] of Object.entries(layout.modes ?? {})) chmodSync(join(dir, path), mode);
  return dir;
}

/** Type, mode and exact bytes of everything below `dir`; an unreadable entry is listed as such. */
function snapshot(dir: string, prefix = ""): string[] {
  let names: string[] = [];
  try {
    names = readdirSync(dir).sort();
  } catch {
    return [`${prefix} (unreadable directory)`];
  }
  return names.flatMap((name) => {
    const path = join(dir, name);
    const info = lstatSync(path);
    const mode = (info.mode & 0o7777).toString(8);
    if (info.isDirectory())
      return [`${prefix}${name}/ ${mode}`, ...snapshot(path, `${prefix}${name}/`)];
    if (info.isSymbolicLink()) return [`${prefix}${name} -> ${readlinkSync(path)}`];
    if (!info.isFile()) return [`${prefix}${name} special ${mode}`];
    let body = "(unreadable)";
    try {
      body = comparable(path, readFileSync(path).toString("latin1"));
    } catch {
      // A mode-000 file: its mode already tells the story.
    }
    return [`${prefix}${name} ${mode} ${JSON.stringify(body)}`];
  });
}

function restore(dir: string, layout: Layout): void {
  for (const path of Object.keys(layout.modes ?? {})) chmodSync(join(dir, path), 0o755);
  rmSync(dir, { recursive: true, force: true });
}

const run = {
  python(dir: string, args: string[], env: Record<string, string>): OpsCommandResult {
    const out = spawnSync(orch.file, [...orch.lead, "operator-turn", ...args], {
      cwd: join(dir, "work"),
      env: { ...env, PYTHONDONTWRITEBYTECODE: "1" },
      encoding: "utf8",
      timeout: PROCESS_HANG_TIMEOUT_MS,
    });
    return {
      status: "handled",
      exitCode: out.status ?? -1,
      stdout: out.stdout,
      stderr: out.stderr,
    };
  },
  port(dir: string, args: string[], env: Record<string, string>, token?: string): OpsCommandResult {
    const ctx = {
      cwd: join(dir, "work"),
      env,
      ...(token === undefined ? {} : { token: () => token }),
    };
    return guardDefer(["operator-turn", ...args], () => runOpsCommand("operator-turn", args, ctx));
  },
};
const envFor = (dir: string, extra: Record<string, string> = {}): Record<string, string> => ({
  HOME: join(dir, "home"),
  PATH: process.env.PATH ?? "/usr/bin:/bin",
  ...(process.env.TZ === undefined ? {} : { TZ: process.env.TZ }),
  ...extra,
});

function notLeaked(result: OpsCommandResult, secrets: string[], where: string): void {
  const text = JSON.stringify(result);
  for (const secret of secrets) assert.ok(!text.includes(secret), `a token leaked into ${where}`);
}

for (const spec of scenarios) {
  await test(spec.name, () => {
    const [py, ts] = [sandbox(spec), sandbox(spec)];
    const tokens = mkdtempSync(join(tmpdir(), "ops-token-"));
    const old = process.umask(spec.umask ?? 0o022);
    try {
      let token = "";
      for (const raw of spec.steps) {
        const args = raw.map((arg) => arg.replaceAll("%F", join(tokens, "tok")));
        const expected = run.python(py, args, envFor(py, spec.env));
        const fresh = PRINTED.exec(expected.status === "handled" ? expected.stdout : "")?.[1];
        const seen = [token, TOKEN].filter((secret) => secret !== "");
        const got = run.port(ts, args, envFor(ts, spec.env), fresh);
        assert.deepEqual(got, expected, `${args.join(" ")}`);
        assert.deepEqual(snapshot(ts), snapshot(py), `tree after ${args.join(" ")}`);
        if (fresh === undefined) notLeaked(got, seen, "the output");
        else assert.match(fresh, MINTED);
        token = fresh ?? token;
        writeFileSync(join(tokens, "tok"), token);
        for (const secret of token === "" ? [] : [token]) {
          assert.ok(!snapshot(ts).join("\n").includes(secret), "the token reached a file");
        }
      }
    } finally {
      process.umask(old);
      restore(py, spec);
      restore(ts, spec);
      rmSync(tokens, { recursive: true, force: true });
    }
  });
}

for (const [group, specs] of [
  ["deferred", defers],
  ["locked down", locked],
] as const) {
  for (const spec of specs) {
    await test(`${group}: ${spec.name} defers and writes nothing`, () => {
      // Permissions do not bind root, so a mode-000 file only stops ordinary users.
      if (group === "locked down" && process.getuid?.() === 0) return;
      const dir = sandbox(spec);
      try {
        const before = snapshot(dir);
        for (const args of spec.steps) {
          const got = run.port(dir, args, envFor(dir, spec.env));
          assert.equal(got.status, "defer", `${args.join(" ")} gave ${JSON.stringify(got)}`);
          assert.ok(!JSON.stringify(got).includes(TOKEN));
        }
        assert.deepEqual(snapshot(dir), before);
      } finally {
        restore(dir, spec);
      }
    });
  }
}

await test("the lease code opens each path once and compares digests in constant time", () => {
  const source = (file: string): string => readFileSync(new URL(file, import.meta.url), "utf8");
  for (const file of ["turn-files.ts", "operator-turn.ts"])
    assert.doesNotMatch(source(file), SYNC, file);
  assert.match(source("operator-turn.ts"), TIMING);
});
