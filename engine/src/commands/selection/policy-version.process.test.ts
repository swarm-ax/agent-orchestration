import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  closeSync,
  constants,
  mkdirSync,
  mkdtempSync,
  openSync,
  readSync,
  rmSync,
  symlinkSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

import { PROCESS_HANG_TIMEOUT_MS } from "../../../tooling/process-timeout.fixture.ts";
import type { Policy } from "../../core/entry.ts";
import { setRpcNoStdin } from "../../stdin-handover.ts";
import { compatibilityWarnings } from "./policy-version.ts";

const work = mkdtempSync(join(tmpdir(), "policy-version-"));
after(() => rmSync(work, { recursive: true, force: true }));

const policy: Policy = {
  found: true,
  source: "AGENTS.md",
  fields: new Map(),
  warnings: [],
  errors: [],
  invalidFields: new Set(),
  typed: true,
};
const unknown = [["Board", "extra"]];
const original = "update agent-orchestration using the original installation method";
const warning = (update: string) =>
  `warning: AGENTS.md: unknown policy key 'Board.extra' ignored; ${update}`;

const needsPython = (error: unknown) => String(error).includes("skill lock needs Python");

const locks: [string, (path: string) => void, string | typeof needsPython][] = [
  ["missing", () => undefined, original],
  ["a directory", (path) => mkdirSync(path), original],
  [
    "unreadable",
    (path) => {
      writeFileSync(path, "{}");
      chmodSync(path, 0);
    },
    original,
  ],
  ["not UTF-8", (path) => writeFileSync(path, Buffer.from([0xff])), needsPython],
  ["not JSON", (path) => writeFileSync(path, "{"), needsPython],
  ["without the skill", (path) => writeFileSync(path, '{"skills":{}}'), original],
  [
    "naming the skill",
    (path) => writeFileSync(path, '{"skills":{"agent-orchestration":{}}}'),
    "run npx skills update agent-orchestration -g",
  ],
];

for (const [name, make, expected] of locks)
  void test("a skill lock that is " + name + " reads the same under RPC", () => {
    const home = mkdtempSync(join(work, "home-"));
    mkdirSync(join(home, ".agents"));
    make(join(home, ".agents/.skill-lock.json"));
    for (const rpc of [false, true]) {
      const prior = setRpcNoStdin(rpc);
      try {
        const run = () => compatibilityWarnings(home, policy, unknown, home);
        if (typeof expected === "function") assert.throws(run, expected);
        else assert.deepEqual(run(), [warning(expected)]);
      } finally {
        setRpcNoStdin(prior);
      }
    }
  });

for (const [name, lock] of [
  ["global", "home/.agents/.skill-lock.json"],
  ["project", "repo/skills-lock.json"],
] as const)
  void test(
    `a ${name} skill lock linked to the frame pipe leaves the next frame unread`,
    { skip: process.platform !== "linux" },
    () => {
      const dir = mkdtempSync(join(work, "pipe-"));
      mkdirSync(join(dir, "home/.agents"), { recursive: true });
      mkdirSync(join(dir, "repo"));
      symlinkSync("/dev/stdin", join(dir, lock));
      const pipe = join(dir, "frames");
      assert.equal(spawnSync("mkfifo", [pipe]).status, 0);
      const held = openSync(pipe, constants.O_RDWR | constants.O_NONBLOCK);
      try {
        writeSync(held, "next frame\n");
        const url = (file: string) => JSON.stringify(new URL(file, import.meta.url).href);
        // A child with the pipe as its stdin, so a blocking read is killed with it.
        const child = spawnSync(
          process.execPath,
          [
            "--input-type=module",
            "-e",
            `import { setRpcNoStdin } from ${url("../../stdin-handover.ts")};
import { compatibilityWarnings } from ${url("policy-version.ts")};
setRpcNoStdin(true);
const [dir] = process.argv.slice(1);
const policy = { fields: new Map(), invalidFields: new Set(), source: "AGENTS.md" };
process.stdout.write(compatibilityWarnings(dir + "/repo", policy, [["Board", "extra"]], dir + "/home").join());`,
            dir,
          ],
          {
            encoding: "utf8",
            stdio: [held, "pipe", "pipe"],
            timeout: PROCESS_HANG_TIMEOUT_MS,
            killSignal: "SIGKILL",
          },
        );
        assert.equal(child.signal, null, "the lock read blocked on the frame pipe");
        assert.equal(child.stdout, warning(original), child.stderr);
        const left = Buffer.alloc(64);
        assert.equal(left.toString("utf8", 0, readSync(held, left)), "next frame\n");
      } finally {
        closeSync(held);
      }
    },
  );
