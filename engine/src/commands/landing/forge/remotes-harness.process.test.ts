// The Python side of the forge remotes tests (B6f0): the oracle run, the seeded remote URLs, the scratch
// tree with its Git environment, and the `_advertised` parse of a port's `ls-remote` output.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after } from "node:test";

import { splitLines } from "../../../core/yaml.ts";
import { isCommitSha } from "../../review/refs.ts";
import { Defer } from "../../review/report-text.ts";
import { generator } from "./gh-harness.process.test.ts";
import type { Gen } from "./gh-harness.process.test.ts";

export { generator };
export type { Gen };

const SCRIPTS = join(import.meta.dirname, "../../../../../skills/agent-orchestration/scripts");
// Absolute, as Python's `gettempdir` makes it: git runs with this tree as its cwd.
export const top = mkdtempSync(join(resolve(tmpdir()), "b6f0-remotes-"));
after(() => rmSync(top, { recursive: true, force: true }));
export const ENV = {
  PATH: process.env["PATH"] ?? "/usr/bin:/bin",
  HOME: top,
  GIT_CONFIG_NOSYSTEM: "1",
};
export const DEFERRED = "<defer>";

const ORACLE = String.raw`
import json, sys
sys.path.insert(0, sys.argv[1])
import orch_core as core
import orch_gate_target as gate
out = []
for op in json.load(sys.stdin):
    kind = op[0]
    if kind == "url":
        out.append(core._landing_remote_repo(op[1].strip()))
    elif kind == "remotes":
        names = gate._remote_names(core, op[1])
        joined = "\n".join(names)
        out.append([names, [list(core._checkout_forge_remotes(op[1], repo, joined)) for repo in op[2]]])
    else:
        out.append(list(gate._advertised(core, op[1], op[2])))
print(json.dumps(out))
`;

/** One Python run of the ops: `["url", url]`, `["remotes", root, repos]` or `["ls-remote", root, remote]`. */
export function python(ops: readonly unknown[], env: Record<string, string> = ENV): unknown[] {
  const run = spawnSync("python3", ["-c", ORACLE, SCRIPTS], {
    env: { ...env, PYTHONIOENCODING: "utf-8", AO_NO_DAEMON: "1" },
    input: JSON.stringify(ops),
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  assert.equal(run.status, 0, String(run.error ?? run.stderr));
  return JSON.parse(run.stdout) as unknown[];
}

/** The port's answer, or `DEFERRED` when it declines to decide. */
export function ported<T>(run: () => T): T | string {
  try {
    return run();
  } catch (error) {
    if (error instanceof Defer) return DEFERRED;
    throw error;
  }
}

/** Git in `cwd` under the scratch environment; its trimmed stdout. */
export function git(cwd: string, args: readonly string[]): string {
  const run = spawnSync("git", args, { cwd, env: ENV, encoding: "utf8" });
  assert.equal(run.status, 0, String(run.error ?? run.stderr));
  return run.stdout.trim();
}

/** Python's `_advertised` parse of a port's output, as `advertised` in target-facts.ts reads it. */
export function advertised(out: string | null): (string | null)[] {
  const lines = out === null ? [] : splitLines(out);
  const [ref = "", tip = ""] = lines;
  if (lines.length !== 2 || !ref.startsWith("ref: refs/heads/")) return [null, null];
  const sha = (tip.split("\t")[0] ?? "").toLowerCase();
  const branch = (ref.split("\t")[0] ?? "").slice("ref: refs/heads/".length);
  return [branch, isCommitSha(sha) ? sha : null];
}

const SCHEMES = ["https", "http", "HTTPS", "Http", "git", "ssh", "SSH", "git+ssh", "ssh+git"];
const ODD_SCHEMES = ["Git+Ssh", "ftp", "file", "svn+ssh", "1ssh", "s_sh", ""];
const USERS = ["", "", "", "git@", "u:p@", "a@b@", "@", "x%40y@", "tok:x-oauth@"];
const HOSTS = [
  "github.com",
  "GitHub.com",
  "GITHUB.COM",
  "ssh.github.com",
  "SSH.GitHub.com",
  "gitlab.example.org",
  "Git.Example.ORG",
  "h",
  "host-1.example",
  "127.0.0.1",
  "a.b.c",
  "",
];
const PORTS = ["", "", "", "", ":", ":22", ":0022", ":443", ":0443", ":80", ":9418", ":0", ":8080"];
const ODD_PORTS = [":65535", ":65536", ":abc", ":1:2", `:${"0".repeat(600)}443`];
const PATHS = [
  "/owner/repo",
  "/Owner/Repo.git",
  "/Owner/Repo.git/",
  "//owner//repo.git//",
  "",
  "/",
  "/a/b/c.git",
  "/repo.git.git",
  "/.git",
  "/o/r.git/.git",
  "/~user/r",
  "/a%20b/r",
  "/a[b]/r",
  "/o/r/",
];
const TAILS = ["", "", "", "", "", "?", "?x=1", "#", "#frag", "?#", "?a#b"];
const SCP_PATHS = ["owner/repo", "Owner/Repo.git", "o/r/", "x.git/", "r", "", ":x", "a:b", "/o/r"];
const ODD = [
  "/abs/path",
  "./rel:x",
  "host:",
  ":path",
  "C:\\repo",
  "file:relative",
  "x",
  "@:y",
  "a@/b:c",
];
const WRAP = [" ", "\n", "\t ", "\f", "\u00a0", "\r\n"];
// Each of these makes the answer depend on Python's version or Unicode tables (R6).
const RARE = ["[::1]", "h%41", "h\u00e9", "\u212a.example"];
const RARE_PORTS = [":+1", ": 1", ":1_0", `:${"0".repeat(700)}1`];
const INJECT = ["\u0001", "\u007f", "\t", "\u00e9", "\u212a"];

/** One remote URL: mostly the URL and scp forms, sometimes odd, wrapped or with a rare part. */
export function remoteUrl(gen: Gen): string {
  let url: string;
  const shape = gen.next();
  if (shape < 0.55) {
    const scheme = gen.maybe(0.1, () => gen.pick(ODD_SCHEMES)) ?? gen.pick(SCHEMES);
    const host = gen.maybe(0.01, () => gen.pick(RARE)) ?? gen.pick(HOSTS);
    const port =
      gen.maybe(0.01, () => gen.pick(RARE_PORTS)) ??
      gen.maybe(0.08, () => gen.pick(ODD_PORTS)) ??
      gen.pick(PORTS);
    url = `${scheme}://${gen.pick(USERS)}${host}${port}${gen.pick(PATHS)}${gen.pick(TAILS)}`;
  } else if (shape < 0.92) {
    const host = gen.pick(HOSTS.filter((name) => name !== "")) + (gen.maybe(0.1, () => ":") ?? "");
    url = `${gen.pick(USERS)}${host}:${gen.pick(["", "/"])}${gen.pick(SCP_PATHS)}`;
  } else {
    url = gen.pick(ODD);
  }
  const at = Math.floor(gen.next() * (url.length + 1));
  url = gen.maybe(0.012, () => url.slice(0, at) + gen.pick(INJECT) + url.slice(at)) ?? url;
  return gen.maybe(0.06, () => gen.pick(WRAP) + url + gen.pick(WRAP)) ?? url;
}
