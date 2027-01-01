import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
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

import { guardDefer } from "../../../tooling/parity/write-guard.ts";
import { PROCESS_HANG_TIMEOUT_MS } from "../../../tooling/process-timeout.fixture.ts";
import { runOpsCommand, type OpsCommandResult } from "./entry.ts";

const root = new URL("../../../../", import.meta.url).pathname;
const oracle = process.env.ORCH_BIN ?? "";
const orch =
  oracle !== ""
    ? { file: oracle, lead: [] as string[] }
    : { file: "python3", lead: [join(root, "skills/agent-orchestration/scripts/orch.py")] };

type Command = "operator-turn" | "usage" | "check";
type Case = {
  name: string;
  command: Command;
  args: string[];
  files?: Record<string, string | Uint8Array>;
  links?: Record<string, string>;
  fifos?: string[];
  env?: Record<string, string>;
  unset?: string[];
  defers?: boolean;
  secret?: string;
};

const TOKEN = "tok_en-Secret0123456789abcdef";
const FUTURE = "2999-01-01T00:00:00+00:00";
const PAST = "2001-01-01T00:00:00+00:00";
const sha = (text: string): string => createHash("sha256").update(text).digest("hex");
const stem = (resource: string): string => sha(resource).slice(0, 32);
const TURNS = "home/.config/agent-orchestration/operator-turns/";
const leaseAt = (resource: string, over: Record<string, unknown> = {}): Record<string, string> => ({
  [`${TURNS}${stem(resource)}.json`]:
    JSON.stringify({
      owner: "thread-1",
      operation: "restart pool",
      fingerprint: null,
      token_sha256: sha(TOKEN),
      acquired_at: "2026-01-01T00:00:00+00:00",
      expires_at: FUTURE,
      ...over,
    }) + "\n",
});
const turn = (name: string, args: string[], extra: Partial<Case> = {}): Case => ({
  name: "operator-turn " + name,
  command: "operator-turn",
  args,
  ...extra,
});
const usage = (name: string, args: string[], extra: Partial<Case> = {}): Case => ({
  name: "usage " + name,
  command: "usage",
  args,
  ...extra,
});
const check = (name: string, args: string[], extra: Partial<Case> = {}): Case => ({
  name: "check " + name,
  command: "check",
  args,
  ...extra,
});
const prefs = (...lines: string[]): Record<string, string> => ({
  "home/.config/agent-orchestration/assets.yaml":
    "preferences:\n" + lines.map((line) => "  " + line).join("\n") + "\n",
});
const assets = (text: string): Record<string, string> => ({
  "home/.config/agent-orchestration/assets.yaml": text,
});
const R = ["--resource", "ci-runners"];
const withToken = (...rest: string[]): string[] => ["verify", ...R, ...rest];
const tokenFile = { "work/tok": TOKEN + "\n" };
const held = (over: Record<string, unknown> = {}): Record<string, string> =>
  leaseAt("ci-runners", over);

const cases: Case[] = [
  turn("no arguments", []),
  turn("verb only", ["status"]),
  turn("resource only", R),
  turn("unrelated verb", ["zzz", ...R]),
  turn("verb close to a choice", ["statu", ...R], { defers: true }),
  turn("resource with dots", ["status", "--resource", "a..b"]),
  turn("resource with space", ["status", "--resource", "a b"]),
  turn("resource too long", ["status", "--resource", "x".repeat(129)]),
  turn("resource blank", ["status", "--resource", ""]),
  turn("resource glued", ["status", "--resource=ci-runners"]),
  turn("status free", ["status", ...R]),
  turn("status flags before the verb", [...R, "status"]),
  turn("status free with --full", ["status", ...R, "--full"]),
  turn("status free, state dir", ["status", ...R, "--state-dir", "state"]),
  turn("status free, state dir slash", ["status", ...R, "--state-dir", "%S/state/"]),
  turn("status free, assets", ["status", ...R, "--assets", "cfg/assets.yaml"]),
  turn("status held", ["status", ...R], { files: held() }),
  turn("status held, state dir", ["status", ...R, "--state-dir", "st"], {
    files: {
      [`work/st/${stem("ci-runners")}.json`]: held()[`${TURNS}${stem("ci-runners")}.json`] ?? "",
    },
  }),
  turn("status held with fingerprint", ["status", ...R], {
    files: held({ fingerprint: "abc 123" }),
  }),
  turn("status held long owner", ["status", ...R], { files: held({ owner: "o".repeat(120) }) }),
  turn("status expired", ["status", ...R], { files: held({ expires_at: PAST }) }),
  turn("status offset expiry", ["status", ...R], {
    files: held({ expires_at: "2999-06-01T12:00:00-05:30" }),
  }),
  turn("status unreadable shape", ["status", ...R], { files: held({ owner: 7 }) }),
  turn("status unreadable digest", ["status", ...R], { files: held({ token_sha256: "nope" }) }),
  turn("status unreadable control text", ["status", ...R], {
    files: held({ operation: "a\u0001b" }),
  }),
  turn("status unreadable fingerprint", ["status", ...R], { files: held({ fingerprint: 3 }) }),
  turn("status unreadable array", ["status", ...R], {
    files: { [`${TURNS}${stem("ci-runners")}.json`]: "[]\n" },
  }),
  turn("status impossible date", ["status", ...R], {
    files: held({ expires_at: "2999-02-30T00:00:00+00:00" }),
    defers: true,
  }),
  turn("status naive date", ["status", ...R], {
    files: held({ expires_at: "2999-01-01T00:00:00" }),
    defers: true,
  }),
  turn("status invalid JSON", ["status", ...R], {
    files: { [`${TURNS}${stem("ci-runners")}.json`]: "{nope" },
    defers: true,
  }),
  turn("status non-ASCII owner", ["status", ...R], { files: held({ owner: "Zoë" }), defers: true }),
  turn("status lease is a directory", ["status", ...R], {
    files: { [`${TURNS}${stem("ci-runners")}.json/inner`]: "x" },
    defers: true,
  }),
  turn("status broken symlink", ["status", ...R], {
    links: { [`${TURNS}${stem("ci-runners")}.json`]: "missing-target" },
    defers: true,
  }),
  turn("status not a directory", ["status", ...R, "--state-dir", "plain/inner"], {
    files: { "work/plain": "file" },
    defers: true,
  }),
  turn("status fifo lease", ["status", ...R], {
    fifos: [`${TURNS}${stem("ci-runners")}.json`],
    defers: true,
  }),
  turn("json status free", ["status", ...R, "--json"]),
  turn("json status free, --full", ["--json", "status", ...R, "--full"]),
  turn("json status held", ["status", ...R, "--json"], {
    files: held({ fingerprint: "abc 123", owner: "o".repeat(120) }),
  }),
  turn("json status expired", ["status", ...R, "--json"], { files: held({ expires_at: PAST }) }),
  turn("json status unreadable", ["status", ...R, "--json"], { files: held({ owner: 7 }) }),
  turn("json status past the byte budget", ["status", ...R, "--json"], {
    files: held({ owner: "o".repeat(17000) }),
  }),
  turn("json verify", withToken("--token", TOKEN, "--json"), { files: held() }),
  turn("json verify wrong token", withToken("--token", "nope", "--json"), { files: held() }),
  turn("json verify expired", withToken("--token", TOKEN, "--json"), {
    files: held({ expires_at: PAST }),
  }),
  turn("json verify drift", withToken("--token", TOKEN, "--fingerprint", "x", "--json"), {
    files: held({ fingerprint: "y" }),
  }),
  turn("json verify not held", withToken("--token", TOKEN, "--json")),
  turn("json verify without token", withToken("--json"), { files: held() }),
  turn("json release without token", ["release", ...R, "--json"]),
  turn("json acquire without owner", ["acquire", ...R, "--json"]),
  turn("json break without reason", ["break", ...R, "--json"]),
  turn("json bad resource", ["status", "--resource", "a..b", "--json"]),
  turn("json argparse error stays plain", ["--json"]),
  turn("status help", ["status", "--help"], { defers: true }),
  turn("status abbreviation", ["status", "--res", "x"], { defers: true }),
  turn("status duplicate flag", ["status", ...R, "--resource", "other"], { defers: true }),
  turn("status --now", ["status", ...R, "--now", "3000-01-01T00:00:00Z"], { files: held() }),
  turn("status non-ASCII resource", ["status", "--resource", "ñ"], { defers: true }),
  turn("status empty home", ["status", ...R], { env: { HOME: "" } }),
  turn("status home unset", ["status", ...R], { unset: ["HOME"], defers: true }),
  turn("status home slash", ["status", ...R], { env: { HOME: "%S/home/" } }),
  turn("verify without token", withToken(), { files: held() }),
  turn("verify both tokens", withToken("--token", TOKEN, "--token-file", "tok"), {
    files: held(),
    secret: TOKEN,
  }),
  turn("verify bad token", withToken("--token", "bad token!"), { files: held() }),
  turn("verify token missing file", withToken("--token-file", "nowhere")),
  turn("verify token directory", withToken("--token-file", "."), { files: held() }),
  turn("verify token /dev/zero", withToken("--token-file", "/dev/zero"), { files: held() }),
  turn("verify token fifo", withToken("--token-file", "fifo"), {
    files: held(),
    fifos: ["work/fifo"],
  }),
  turn("verify token too large", withToken("--token-file", "tok"), {
    files: { ...held(), "work/tok": "a".repeat(257) },
  }),
  turn("verify token exact limit", withToken("--token-file", "tok"), {
    files: { ...held(), "work/tok": "a".repeat(256) },
  }),
  turn("verify token not UTF-8", withToken("--token-file", "tok"), {
    files: { ...held(), "work/tok": Uint8Array.from([0xff, 0xfe, 10]) },
  }),
  turn("verify token broken symlink", withToken("--token-file", "tok"), {
    files: held(),
    links: { "work/tok": "gone" },
  }),
  turn("verify token file ok", withToken("--token-file", "tok"), {
    files: { ...held(), ...tokenFile },
    secret: TOKEN,
  }),
  turn("verify token file with blanks", withToken("--token-file", "tok"), {
    files: { ...held(), "work/tok": `\t ${TOKEN} \r\n` },
    secret: TOKEN,
  }),
  turn("verify glued token", ["verify", "--resource=ci-runners", `--token=${TOKEN}`], {
    files: held(),
    secret: TOKEN,
  }),
  turn("verify token inline ok", withToken("--token", TOKEN), { files: held(), secret: TOKEN }),
  turn("verify not held", withToken("--token", TOKEN), { secret: TOKEN }),
  turn("verify same-length wrong digest", withToken("--token", TOKEN), {
    files: held({ token_sha256: sha("other_token") }),
  }),
  turn("verify wrong token", withToken("--token", "other_token"), { files: held() }),
  turn("verify expired", withToken("--token", TOKEN), {
    files: held({ expires_at: PAST }),
    secret: TOKEN,
  }),
  turn("verify unreadable lease", withToken("--token", TOKEN), {
    files: held({ owner: "a\u0007" }),
    secret: TOKEN,
  }),
  turn("verify matching fingerprint", withToken("--token", TOKEN, "--fingerprint", "f1"), {
    files: held({ fingerprint: "f1" }),
    secret: TOKEN,
  }),
  turn("verify drifted fingerprint", withToken("--token", TOKEN, "--fingerprint", "it's"), {
    files: held({ fingerprint: "f1" }),
    secret: TOKEN,
  }),
  turn(
    "verify fingerprint when none was recorded",
    withToken("--token", TOKEN, "--fingerprint", "f2"),
    {
      files: held(),
      secret: TOKEN,
    },
  ),
  turn("verify fingerprint invalid", withToken("--token", TOKEN, "--fingerprint", ""), {
    files: held(),
    secret: TOKEN,
  }),
  turn(
    "verify fingerprint too long",
    withToken("--token", TOKEN, "--fingerprint", "f".repeat(201)),
    { files: held() },
  ),
  turn("verify token starting with dash", withToken("--token", "-abc"), { defers: true }),
  turn("acquire bad resource", ["acquire", "--resource", "a..b"]),
  turn("renew without token", ["renew", ...R]),
  turn("renew with both tokens", ["renew", ...R, "--token", TOKEN, "--token-file", "tok"], {
    files: tokenFile,
    secret: TOKEN,
  }),
  turn("renew with a directory as token file", ["renew", ...R, "--token-file", "."]),
  turn("release without token", ["release", ...R]),
  turn("release with bad token", ["release", ...R, "--token", "no good"]),
  turn("release with bad fingerprint", ["release", ...R, "--token", TOKEN, "--fingerprint", "\t"], {
    secret: TOKEN,
  }),
  turn("release with bad token and fingerprint", [
    "release",
    ...R,
    "--token",
    "x y",
    "--fingerprint",
    "",
  ]),
  usage("no arguments", []),
  usage("source only", ["--from", "manual"]),
  usage("unknown source", ["--from", "bogus"], { defers: true }),
  usage("telemetry off by default", ["--from", "manual"]),
  usage("telemetry off, glued source", ["--from=codex", "--full"]),
  usage("telemetry off, role and ids", [
    "--from",
    "t3",
    "--run-id",
    "r1",
    "--role",
    "reviewer",
    "--model",
    "m",
  ]),
  usage("telemetry explicitly off", ["--from", "manual"], {
    files: prefs("ledger:", "  usage_enabled: false"),
  }),
  usage("telemetry string true", ["--from", "manual"], {
    files: prefs("ledger:", "  usage_enabled: 'true'"),
  }),
  usage("telemetry unrelated assets", ["--from", "manual"], {
    files: prefs("ledger:", "  layout: single"),
  }),
  usage("telemetry off, explicit assets", ["--from", "manual", "--assets", "a.yaml"], {
    files: { "work/a.yaml": "preferences: {}\n" },
  }),
  usage("telemetry off, empty assets", ["--from", "manual"], {
    files: { "home/.config/agent-orchestration/assets.yaml": "" },
  }),
  usage("telemetry off, assets variable", ["--from", "manual"], {
    files: { "work/env.yaml": "preferences: {}\n" },
    env: { AGENT_ORCHESTRATION_ASSETS: "%S/work/env.yaml" },
  }),
  usage("telemetry yes", ["--from", "manual"], { files: prefs("ledger:", "  usage_enabled: yes") }),
  usage("telemetry capitalized", ["--from", "manual"], {
    files: prefs("ledger:", "  usage_enabled: True"),
  }),
  usage("telemetry later duplicate off", ["--from", "manual"], {
    files: prefs("ledger:", "  usage_enabled: true", "  usage_enabled: false"),
  }),
  usage("telemetry on with comment", ["--from", "manual"], {
    files: prefs("ledger:", "  usage_enabled: true # note"),
  }),
  usage("assets tab indented", ["--from", "manual"], {
    files: assets("preferences:\n\tledger: 1\n"),
  }),
  usage("assets unclosed list", ["--from", "manual"], { files: assets("a: [oops\n") }),
  usage("assets document marker", ["--from", "manual"], { files: assets("---\na: b\n") }),
  usage("assets blank lines", ["--from", "manual"], { files: assets("\n\n") }),
  usage("assets overindented", ["--from", "manual"], { files: assets("a: b\n  c: d\n") }),
  usage("assets preferences scalar", ["--from", "manual"], { files: assets("preferences: 3\n") }),
  usage("assets bare scalar", ["--from", "manual"], {
    files: assets("key without colon\n"),
    defers: true,
  }),
  usage("telemetry on", ["--from", "manual"], {
    files: prefs("ledger:", "  usage_enabled: true"),
  }),
  usage("providers overlay", ["--from", "manual"], {
    files: { "home/.config/agent-orchestration/assets.yaml": "providers:\n  - id: a\n" },
  }),
  usage("harness signal without overlay", ["--from", "manual"], { env: { CODEX_THREAD_ID: "t" } }),
  usage("the active harness disables telemetry", ["--from", "manual"], {
    env: { T3CODE_THREAD_ID: "thread", CODEX_THREAD_ID: "another-thread" },
    files: assets(`preferences: {ledger: {usage_enabled: true}}
harnesses:
  t3: {preferences: {ledger: {usage_enabled: false}}}
  codex: {preferences: {ledger: {usage_enabled: true}}}
`),
  }),
  usage("linked assets", ["--from", "manual"], {
    files: { "home/.config/agent-orchestration/settings.yaml": "preferences: {}\n" },
    links: { "home/.config/agent-orchestration/assets.yaml": "settings.yaml" },
  }),
  usage("assets broken symlink", ["--from", "manual"], {
    links: { "home/.config/agent-orchestration/assets.yaml": "gone" },
    defers: true,
  }),
  usage("assets is a directory", ["--from", "manual", "--assets", "."], { defers: true }),
  usage("assets not a directory", ["--from", "manual", "--assets", "f/x"], {
    files: { "work/f": "x" },
    defers: true,
  }),
  usage("assets not UTF-8", ["--from", "manual"], {
    files: { "home/.config/agent-orchestration/assets.yaml": Uint8Array.from([255, 10]) },
    defers: true,
  }),
  usage("assets not a mapping", ["--from", "manual"], {
    files: { "home/.config/agent-orchestration/assets.yaml": "- a\n" },
    defers: true,
  }),
  usage("assets fifo", ["--from", "manual", "--assets", "pipe"], {
    fifos: ["work/pipe"],
    defers: true,
  }),
  usage("both refresh flags", ["--from", "manual", "--refresh", "--refresh-from", "x:y"]),
  usage("repo checkout", ["--from", "manual", "--repo", "."], { defers: true }),
  usage("map-from", ["--from", "claude", "--map-from", "t3", "x"]),
  usage("idempotency key", ["--from", "manual", "--idempotency-key", "k"], { defers: true }),
  usage("blank ledger", ["--from", "manual", "--ledger", " "], { defers: true }),
  usage("bad role", ["--from", "manual", "--role", "boss"], { defers: true }),
  check("previous without available", ["--previous-discovery", "prev.json"]),
  check("previous with pairs", [
    "--previous-discovery",
    "p.json",
    "--available",
    "claude:claude-opus-5-5",
  ]),
  check("previous with control text", ["--previous-discovery", "a\tb"]),
  check("available file missing", ["--available", "@nope.json"]),
  check("available file missing, leading blanks", ["--available", "@  nope.json"]),
  check("available at sign only", ["--available", "@"]),
  check("available blank path", ["--available", "@   "]),
  check("available directory", ["--available", "@."]),
  check("available not UTF-8", ["--available", "@bad.txt"], {
    files: { "work/bad.txt": Uint8Array.from([0xc3, 0x28]) },
  }),
  check("available broken symlink", ["--available", "@link"], { links: { "work/link": "gone" } }),
  check("available not a directory", ["--available", "@work/f/x"], { files: { "work/f": "x" } }),
  check("available path ending in parenthesis", ["--available", "@nope)"]),
  check("available control text", ["--available", "@a\tb"]),
  check("available and previous missing", [
    "--available",
    "@a.json",
    "--previous-discovery",
    "b.json",
  ]),
  check("available readable", ["--available", "@ok.txt"], {
    files: { "work/ok.txt": "claude:claude-opus-5-5\n" },
    defers: true,
  }),
  check("available fifo", ["--available", "@pipe"], { fifos: ["work/pipe"], defers: true }),
  check("available pairs", ["--available", "claude:claude-opus-5-5"], { defers: true }),
  check("plain check", [], { defers: true }),
  check("blank catalog", ["--catalog", ""], { defers: true }),
  check("abbreviation", ["--avail", "@x"], { defers: true }),
];

function walk(dir: string, prefix = ""): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    const label = prefix + entry.name;
    if (entry.isDirectory()) return [label + "/", ...walk(path, label + "/")];
    if (entry.isSymbolicLink()) return [`${label} -> ${readlinkSync(path)}`];
    if (!entry.isFile()) return [`${label} (special)`];
    return [`${label} ${createHash("sha256").update(readFileSync(path)).digest("hex")}`];
  });
}

function lay(dir: string, spec: Case): void {
  mkdirSync(join(dir, "work"), { recursive: true });
  mkdirSync(join(dir, "home"), { recursive: true });
  for (const [path, body] of Object.entries(spec.files ?? {})) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), body);
  }
  for (const [path, target] of Object.entries(spec.links ?? {})) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    symlinkSync(target, join(dir, path));
  }
  for (const path of spec.fifos ?? []) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    assert.equal(spawnSync("mkfifo", [join(dir, path)]).status, 0);
  }
}

function runBoth(spec: Case, dir: string): { port: OpsCommandResult; python?: OpsCommandResult } {
  const sub = (text: string): string => text.replaceAll("%S", dir);
  const args = spec.args.map(sub);
  const env: Record<string, string> = {
    HOME: join(dir, "home"),
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    ...Object.fromEntries(Object.entries(spec.env ?? {}).map(([key, value]) => [key, sub(value)])),
  };
  for (const name of spec.unset ?? []) delete env[name];
  const cwd = join(dir, "work");
  const port = guardDefer([spec.command, ...args], () =>
    runOpsCommand(spec.command, args, { cwd, env }),
  );
  if (spec.defers === true) return { port };
  const run = spawnSync(orch.file, [...orch.lead, spec.command, ...args], {
    cwd,
    env: { ...env, PYTHONDONTWRITEBYTECODE: "1", _AO_HANDED_OFF: "1" },
    encoding: "utf8",
    timeout: PROCESS_HANG_TIMEOUT_MS,
  });
  const python = {
    status: "handled" as const,
    exitCode: run.status ?? -1,
    stdout: run.stdout,
    stderr: run.stderr,
  };
  return { port, python };
}

for (const spec of cases) {
  await test(spec.name, () => {
    const dir = mkdtempSync(join(tmpdir(), "ops-parity-"));
    try {
      lay(dir, spec);
      const before = walk(dir);
      const { port, python } = runBoth(spec, dir);
      assert.deepEqual(walk(dir), before, "the sandbox must stay untouched");
      if (python === undefined) {
        assert.equal(port.status, "defer", `expected a defer, got ${JSON.stringify(port)}`);
        return;
      }
      assert.deepEqual(port, python);
      if (spec.secret !== undefined && port.status === "handled") {
        assert.ok(!port.stdout.includes(spec.secret) && !port.stderr.includes(spec.secret));
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
}

await test("the table covers handled and deferred cases of every command", () => {
  for (const command of ["operator-turn", "usage", "check"] as const) {
    const own = cases.filter((spec) => spec.command === command);
    assert.ok(own.some((spec) => spec.defers !== true) && own.some((spec) => spec.defers === true));
  }
});

await test("a symlinked lease defers instead of being followed", () => {
  const dir = mkdtempSync(join(tmpdir(), "ops-parity-"));
  try {
    const spec = turn("status symlinked lease", ["status", ...R], {
      files: { "work/real.json": held()[`${TURNS}${stem("ci-runners")}.json`] ?? "" },
      links: { [`${TURNS}${stem("ci-runners")}.json`]: "../../../../work/real.json" },
    });
    lay(dir, spec);
    const before = walk(dir);
    assert.equal(runBoth(spec, dir).port.status, "defer");
    assert.deepEqual(walk(dir), before);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

await test("token files never leak descriptors", () => {
  const dir = mkdtempSync(join(tmpdir(), "ops-parity-"));
  try {
    const spec = turn("verify", withToken("--token-file", "tok"), {
      files: { ...held(), ...tokenFile },
    });
    lay(dir, spec);
    mkdirSync(join(dir, "work/dir"));
    assert.equal(spawnSync("mkfifo", [join(dir, "work/fifo")]).status, 0);
    const open = (): number => readdirSync("/proc/self/fd").length;
    const before = open();
    for (const file of ["tok", "dir", "fifo", "/dev/zero", "missing"]) {
      for (let round = 0; round < 50; round++) {
        const env = { HOME: join(dir, "home") };
        runOpsCommand("operator-turn", withToken("--token-file", file), {
          cwd: join(dir, "work"),
          env,
        });
      }
    }
    assert.equal(open(), before);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

await test("a NUL byte in a path defers instead of reporting an unreadable file", () => {
  const env = { HOME: "/nonexistent" };
  for (const args of [
    ["--available", "@a\0b"],
    ["--previous-discovery", "a\0b"],
  ])
    assert.equal(runOpsCommand("check", args, { cwd: "/", env }).status, "defer");
  assert.equal(
    runOpsCommand("operator-turn", ["status", "--resource", "a\0b"], { cwd: "/", env }).status,
    "defer",
  );
});

await test("an unknown command defers", () => {
  assert.equal(runOpsCommand("log", [], { cwd: "/", env: {} }).status, "defer");
  assert.equal(runOpsCommand("constructor", [], { cwd: "/", env: {} }).status, "defer");
});
