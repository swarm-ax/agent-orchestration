// Gives a child its standard input as the engine does, for `stdin-flow-cases.ts`, which runs this in
// Node and as a scriptc binary.
//   dispatch <bytes>              `dispatch` with that many bytes of input
//   handover <limit>              `dispatch` after a command read more than <limit> bytes of stdin
//   feed <limit> <file> <script>  `feedStdin` to `sh -c <script>`, then prints whether the
//                                 descriptor of stdin was closed exactly once
import { Buffer } from "node:buffer";
import { spawn } from "node:child_process";
import { closeSync, openSync, readFileSync } from "node:fs";
import process from "node:process";

import { dispatch } from "../../src/dispatcher.ts";
import { feedStdin, readStdin, resetStdinHandover } from "../../src/stdin-handover.ts";

const mode = process.argv[2] ?? "";
const count = Number(process.argv[3] ?? "0");

function feed(file: string, script: string): void {
  const free = openSync(file, "r");
  closeSync(free);
  // The descriptor that a pipe is opened on takes the lowest free number.
  readStdin(count);
  const child = spawn("sh", ["-c", script], { stdio: ["pipe", "inherit", "inherit"] });
  feedStdin(child);
  let reused = -1;
  // A second close either throws EBADF or closes this file, which took the number.
  child.once("exit", () => {
    reused = openSync(file, "r");
  });
  child.once("close", (code) => {
    setTimeout(() => {
      resetStdinHandover();
      const text = readFileSync(reused, "utf8");
      console.log(`${code} ${reused === free} ${text}`);
    }, 50);
  });
}

if (mode === "dispatch") dispatch(["probe"], Buffer.alloc(count, "0123456789abcdef\n"));
else if (mode === "handover") {
  readStdin(count);
  dispatch(["probe"]);
} else feed(process.argv[4] ?? "", process.argv[5] ?? "");
