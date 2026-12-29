// Unit rows for the forge remotes (B6f0, design R1-R9): `_landing_remote_repo`, `fetch_repositories`,
// `_checkout_forge_remotes` and the `git ls-remote` of `_advertised`, on a fake Git and a fake Exec.
import assert from "node:assert/strict";
import { test } from "node:test";

import type { Exec, ExecOutcome, ExecRequest, GitResult } from "../../../core/git-exec.ts";
import type { Git } from "../../review/refs.ts";
import { Defer } from "../../review/report-text.ts";
import { forgeRepoIdentity } from "../forge-item.ts";
import {
  advertisedHead,
  checkoutForgeRemotes,
  fetchRepositories,
  landingRemoteRepo,
  remotePorts,
} from "./entry.ts";

const DEFER = "defer";

// [url, `_landing_remote_repo(url)`], where `defer` marks a url whose answer depends on Python's version
// or Unicode tables.
const ROWS: readonly (readonly [string, string | null])[] = [
  // R1: the URL form's scheme, query and fragment.
  ["https://github.com/Owner/Repo.git", "github.com/Owner/Repo"],
  ["HTTPS://GitHub.COM/Owner/Repo", "github.com/Owner/Repo"],
  ["Git+SSH://h/x", "h/x"],
  ["ssh+git://h/x", "h/x"],
  ["git://h/x", "h/x"],
  ["ftp://h/x", null],
  ["file:///x", null],
  ["1http://h/x", null],
  ["ht tp://h/x", null],
  ["constructor://h/x", null],
  ["toString://h/x", null],
  ["h://x", null],
  // Only `//` after the scheme starts a netloc.
  ["https:/h://x", "/h://x"],
  ["https://h/x?", "h/x"],
  ["https://h/x?a", null],
  ["https://h/x#", "h/x"],
  ["https://h/x#f", null],
  ["https://h?x", null],
  ["https://h/x?#", "h/x"],
  // R2: the host after the last `@`, lowercased, and the port.
  ["HTTPS://U:P@GitHub.COM:0443/Owner/Repo.git/", "github.com/Owner/Repo"],
  ["https://a@b@h/x", "h/x"],
  ["https://@h/x", "h/x"],
  ["https:///x", "/x"],
  ["https://h", "h/"],
  ["https://h/", "h/"],
  ["http://h:80/a", "h/a"],
  ["http://h:8080/a", "h:8080/a"],
  ["http://h:08080/a", "h:8080/a"],
  ["https://h:443/a", "h/a"],
  ["https://h:80/a", "h:80/a"],
  ["git://h:9418/a.git", "h/a"],
  ["git://h:22/a", "h:22/a"],
  ["ssh://h:0022/a", "h/a"],
  ["git+ssh://h:22/x", "h/x"],
  ["ssh+git://h:0022/x", "h/x"],
  ["ssh://h:0/x", "h/x"],
  ["https://h:/x", "h/x"],
  ["https://h:65535/x", "h:65535/x"],
  ["https://h:65536/x", null],
  ["https://h:abc/x", null],
  ["https://h:1:2/x", null],
  [`https://h:${"0".repeat(600)}8080/x`, "h:8080/x"],
  // Python reads 640 digits under any `sys.set_int_max_str_digits` limit.
  [`https://h:${"0".repeat(636)}8080/x`, "h:8080/x"],
  // R3: GitHub's SSH host on port 443.
  ["ssh://git@ssh.github.com:443/o/r.git", "github.com/o/r"],
  ["git+ssh://ssh.github.com:443/o/r", "github.com/o/r"],
  ["ssh+git://SSH.GitHub.com:0443/o/r", "github.com/o/r"],
  ["ssh://ssh.github.com/o/r", "ssh.github.com/o/r"],
  ["ssh://ssh.github.com:22/o/r", "ssh.github.com/o/r"],
  ["https://ssh.github.com:443/o/r", "ssh.github.com/o/r"],
  // R4: the path's slashes and one `.git`.
  ["https://h//o//r.git//", "h/o//r"],
  ["https://h/r.git.git", "h/r.git"],
  ["https://h/.git", "h/"],
  ["https://h/o/legit", "h/o/legit"],
  ["https://h/a%20b", "h/a%20b"],
  ["https://h/a[b]", "h/a[b]"],
  ["https://u%40x@h/x", "h/x"],
  // R5: the scp form.
  ["git@github.com:Owner/Repo.git", "github.com/Owner/Repo"],
  ["github.com:/o/r/", "github.com/o/r"],
  ["Host:path", "host/path"],
  ["a@b@c:d", "b@c/d"],
  ["a/b@h:x", null],
  ["git@h:/", "h/"],
  ["git@h:x.git/", "h/x"],
  ["/abs/path", null],
  ["./x:y", null],
  ["host:", null],
  [":path", null],
  ["", null],
  ["git@[::1]:x", "[/:1]:x"],
  // R6: what Python's version or Unicode tables decide.
  ["https://h/\u00e9", DEFER],
  ["git@h\u00e9:x", DEFER],
  ["https://h/x\u0001", DEFER],
  ["https://h/x\ty", DEFER],
  ["https://h/x\u007f", DEFER],
  ["https://[::1]/x", DEFER],
  ["https://h]/x", DEFER],
  ["https://h[/x", DEFER],
  ["https://H%41ABC/x", "h%41abc/x"],
  ["https://h:+1/x", DEFER],
  ["https://h: 1/x", DEFER],
  ["https://h:1 /x", DEFER],
  ["https://h:1_0/x", DEFER],
  [`https://h:${"0".repeat(637)}8080/x`, DEFER],
];

void test("a remote URL names its repository as `_landing_remote_repo` does (R1-R6)", () => {
  for (const [url, expected] of ROWS) {
    let actual: string | null;
    try {
      actual = landingRemoteRepo(url);
    } catch (error) {
      assert.ok(error instanceof Defer, url);
      actual = DEFER;
    }
    assert.equal(actual, expected, JSON.stringify(url));
  }
});

void test("a GitHub repository folds to lower case, any other keeps its case", () => {
  assert.equal(forgeRepoIdentity("github.com/Owner/Repo"), "github.com/owner/repo");
  assert.equal(forgeRepoIdentity("gitlab.example/Owner/Repo"), "gitlab.example/Owner/Repo");
  assert.equal(forgeRepoIdentity("GitHub.com/Owner/Repo"), "GitHub.com/Owner/Repo");
  assert.equal(forgeRepoIdentity("github.company/Owner/Repo"), "github.company/Owner/Repo");
});

const enc = new TextEncoder();

function result(code: number, stdout = "", stderr = ""): GitResult {
  return {
    code,
    stdoutBytes: enc.encode(stdout),
    stdout,
    stderr,
    text: code === 0 ? stdout : stdout + stderr,
  };
}

// `remote get-url` answers by remote name; a name it does not know exits 2, as Git does.
const URLS: Readonly<Record<string, GitResult>> = {
  origin: result(0, "  https://GitHub.com/O/R.git \n"),
  up: result(0, "git@github.com:o/r\n"),
  ftp: result(0, "ftp://github.com/o/r\n"),
  lab: result(0, "https://lab.example/O/R\n"),
  // `str.strip` removes `\x1c` and `\x85`, which JavaScript's `trim` keeps.
  sep: result(0, "\x1cgit@github.com:o/r\x85\n"),
  slow: result(124, "", "git timed out"),
  gone: result(128, "", "fatal: not a git repository"),
};

function remoteGit(calls: string[][]): Git {
  return (args) => {
    calls.push([...args]);
    const [verb, sub, dashes, name = ""] = args;
    assert.deepEqual([verb, sub, dashes, args.length], ["remote", "get-url", "--", 4]);
    return URLS[name] ?? result(2, "", `error: No such remote '${name}'`);
  };
}

void test("the remotes' fetch URLs name their repositories, and failed reads are skipped (R7)", () => {
  const calls: string[][] = [];
  const names = ["origin", "a\vb", "up", "ftp", "slow", "gone", "lab", "sep"];
  assert.deepEqual(fetchRepositories(remoteGit(calls), names), [
    ["origin", "github.com/o/r"],
    ["up", "github.com/o/r"],
    ["lab", "lab.example/O/R"],
    ["sep", "github.com/o/r"],
  ]);
  // Python joins the names and splits them again with `str.splitlines`, so `a\vb` is two names.
  const asked = calls.map((call) => call[3]);
  assert.deepEqual(asked, ["origin", "a", "b", "up", "ftp", "slow", "gone", "lab", "sep"]);
  assert.deepEqual(fetchRepositories(remoteGit([]), []), []);
});

void test("the checkout's remotes for a repository are those whose identity is its own (R8)", () => {
  const names = ["origin", "up", "ftp", "lab"];
  assert.deepEqual(checkoutForgeRemotes(remoteGit([]), "github.com/O/R", names), ["origin", "up"]);
  assert.deepEqual(checkoutForgeRemotes(remoteGit([]), "lab.example/O/R", names), ["lab"]);
  assert.deepEqual(checkoutForgeRemotes(remoteGit([]), "lab.example/o/r", names), []);
});

const ROOT = "/work/checkout";
const ENV = { PATH: "/usr/bin", HOME: "/home/x", GIT_INDEX_FILE: "/tmp/i", LANG: "C.UTF-8" };

function fakeExec(outcome: ExecOutcome, requests: ExecRequest[]): Exec {
  return (request) => {
    requests.push(request);
    return outcome;
  };
}

const exit = (status: number, stdout: Uint8Array | string, stderr: Uint8Array | string = "") => ({
  kind: "exit" as const,
  status,
  stdout: typeof stdout === "string" ? enc.encode(stdout) : stdout,
  stderr: typeof stderr === "string" ? enc.encode(stderr) : stderr,
});

const LISTED = "ref: refs/heads/main\tHEAD\r\nabc\tHEAD\r\n";

void test("the advertised head is `ls-remote` from the checkout under 5 s, or null (R9)", () => {
  const requests: ExecRequest[] = [];
  const read = (outcome: ExecOutcome, remote = "origin") =>
    advertisedHead(fakeExec(outcome, requests), ROOT, ENV, remote);
  assert.equal(read(exit(0, LISTED)), "ref: refs/heads/main\tHEAD\nabc\tHEAD\n");
  const [request] = requests;
  assert.ok(request !== undefined);
  assert.deepEqual(
    [request.file, request.args, request.cwd, request.timeoutMs, request.input.length],
    ["git", ["ls-remote", "--symref", "--", "origin", "HEAD"], ROOT, 5000, 0],
  );
  assert.equal(request.env["GIT_TERMINAL_PROMPT"], "0");
  assert.equal(request.env["PATH"], "/usr/bin");
  assert.equal(request.env["GIT_INDEX_FILE"], undefined);
  assert.equal(read(exit(0, "x\rref\n")), "x\nref\n");
  assert.equal(read(exit(0, "")), "");
  // check=True, the timeout, an OSError and strict UTF-8 output are None in Python.
  assert.equal(read(exit(2, LISTED)), null);
  assert.equal(read(exit(-9, "")), null);
  assert.equal(read({ kind: "timeout" }), null);
  assert.equal(read({ kind: "error", message: "spawn git ENOENT" }), null);
  assert.equal(read(exit(0, Uint8Array.of(0x72, 0xff, 0x0a))), null);
  assert.equal(read(exit(0, "\ufffd\tHEAD\n")), "\ufffd\tHEAD\n");
  // Python decodes with utf-8, not utf-8-sig, so a BOM stays; a failed run is None whatever its stderr.
  assert.equal(read(exit(0, Uint8Array.of(0xef, 0xbb, 0xbf, 0x78, 0x0a))), "\ufeffx\n");
  assert.equal(read(exit(2, LISTED, Uint8Array.of(0xff))), null);
  assert.equal(requests.length, 11);
});

void test("an advertised head Node cannot read or ask for as Python does defers (R9)", () => {
  const requests: ExecRequest[] = [];
  const asked =
    (remote: string, root = ROOT, outcome: ExecOutcome = exit(0, LISTED)) =>
    () =>
      advertisedHead(fakeExec(outcome, requests), root, ENV, remote);
  // Python decodes stderr strictly too: invalid bytes there are None, a real U+FFFD is not.
  assert.equal(asked("origin", ROOT, exit(0, LISTED, Uint8Array.of(0xff)))(), null);
  assert.equal(asked("origin", ROOT, exit(0, LISTED, "\ufffd"))(), LISTED.replaceAll("\r", ""));
  assert.throws(asked("a\0b"), Defer);
  assert.throws(asked("\ud800"), Defer);
  assert.throws(asked("origin", "/work/\ud800"), Defer);
  assert.equal(requests.length, 2);
});

void test("the remote ports read through the checkout's Git and Exec (R7-R9)", () => {
  const requests: ExecRequest[] = [];
  const calls: string[][] = [];
  const ports = remotePorts({
    exec: fakeExec(exit(0, LISTED), requests),
    git: remoteGit(calls),
    root: ROOT,
    env: ENV,
  });
  assert.equal(ports.lsRemote("up"), "ref: refs/heads/main\tHEAD\nabc\tHEAD\n");
  assert.deepEqual(requests[0]?.args, ["ls-remote", "--symref", "--", "up", "HEAD"]);
  assert.deepEqual(ports.forgeRemotes("github.com/O/R", ["lab", "up"]), ["up"]);
  assert.deepEqual(
    calls.map((call) => call[3]),
    ["lab", "up"],
  );
});
