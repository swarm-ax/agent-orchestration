// What a child receives through `stdin-handover.ts` and `dispatcher.ts`, run by Node and by a scriptc
// binary (`stdin-flow*.process.test.ts`): each has its own implementation of child-process stdio.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";

/** Far more than a pipe or a socket pair holds. */
const LARGE = 3 * 1024 * 1024;
const RACES = 12;
const READER = `import { createHash } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
await delay(150);
const hash = createHash("sha256");
let size = 0;
for await (const chunk of process.stdin) {
  hash.update(chunk);
  size += chunk.length;
  await delay(1);
}
console.log(size, hash.digest("hex"));
`;

const pattern = (size: number) => Buffer.alloc(size, "0123456789abcdef\n");
const received = (data: Buffer) =>
  `${data.length} ${createHash("sha256").update(data).digest("hex")}\n`;

/** Runs every case on `command`, the probe's command line. */
export function checkStdinFlow(command: readonly string[]): void {
  const root = mkdtempSync(join(tmpdir(), "stdin-flow-"));
  try {
    const python = (name: string, script: string): string => {
      mkdirSync(join(root, name));
      writeFileSync(join(root, name, "python3"), `#!/bin/sh\n${script}\n`, { mode: 0o755 });
      return `${join(root, name)}:${process.env.PATH ?? ""}`;
    };
    const reader = join(root, "reader.mjs");
    writeFileSync(reader, READER);
    const slowReader = `'${process.execPath}' '${reader}'`;
    const slow = python("slow", `exec ${slowReader}`);
    const deaf = python("deaf", "exec <&-\nsleep 0.2\nexit 3");
    const kept = join(root, "kept");
    writeFileSync(kept, "kept");

    /** `how`: standard input is the file itself, or a pipe from it. */
    const run = (how: "file" | "pipe", data: Buffer, args: readonly string[], PATH = slow) => {
      const file = join(root, "input");
      writeFileSync(file, data);
      const script = how === "file" ? 'exec "$@" < "$0"' : 'cat "$0" 2>/dev/null | "$@"';
      const done = spawnSync("sh", ["-c", script, file, ...command, ...args], {
        encoding: "utf8",
        env: { ...process.env, PATH },
        timeout: 60_000,
      });
      const label = `${how} ${data.length} ${args.join(" ")}`;
      assert.equal(done.stderr, "", label);
      return { label, status: done.status, stdout: done.stdout };
    };
    const expect = (done: ReturnType<typeof run>, status: number, stdout: string) =>
      assert.deepEqual([done.status, done.stdout], [status, stdout], done.label);

    // More than the pipe holds, to a slow reader: every byte arrives, in order.
    for (const size of [LARGE, 1, 0]) {
      const data = pattern(size);
      expect(run("file", Buffer.alloc(0), ["dispatch", String(size)]), 0, received(data));
      // Held in part, with the rest still to come, and held whole.
      for (const limit of ["0", String(2 * LARGE)])
        for (const how of ["file", "pipe"] as const)
          expect(run(how, data, ["handover", limit]), 0, received(data));
    }

    // A child that closes its input early decides the status; EPIPE is not an error.
    expect(run("file", Buffer.alloc(0), ["dispatch", String(LARGE)], deaf), 3, "");
    for (const how of ["file", "pipe"] as const)
      expect(run(how, pattern(LARGE), ["handover", "0"], deaf), 3, "");

    if (process.platform !== "linux") return; // only Linux opens the pipe again
    const feed = (data: Buffer, limit: number, script: string) =>
      run("pipe", data, ["feed", String(limit), kept, script]);
    expect(feed(pattern(LARGE), 0, slowReader), 0, `${received(pattern(LARGE))}0 true kept\n`);
    expect(feed(Buffer.alloc(0), -1, slowReader), 0, `${received(Buffer.alloc(0))}0 true kept\n`);
    expect(feed(pattern(LARGE), 0, "exec <&-; sleep 0.2"), 0, "0 true kept\n");
    // The child leaves while its pipe drains: exit, drain, error and the end come close together.
    for (let race = 0; race < RACES; race += 1) {
      const blocks = `dd bs=65536 count=${race * 4} of=/dev/null 2>/dev/null`;
      expect(feed(pattern(LARGE), 0, blocks), 0, "0 true kept\n");
    }
    expect(feed(pattern(LARGE), 0, "cat >/dev/null"), 0, "0 true kept\n");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}
