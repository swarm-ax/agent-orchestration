import { spawnSync } from "node:child_process";
import process from "node:process";

import { record } from "./contracts.ts";

export interface DoctorIo {
  remote: (raw: string) => Promise<string | undefined>;
  worktree: () => string;
  write: (text: string) => void;
}

function gitRoot(): string {
  const run = spawnSync("git", ["rev-parse", "--show-toplevel"], { encoding: "utf8" });
  return run.status === 0 && run.stdout.trim() !== "" ? run.stdout.trim() : process.cwd();
}

async function liveIo(): Promise<DoctorIo> {
  const { remote } = await import("./daemon-checkout.ts");
  return { remote, worktree: gitRoot, write: (text) => process.stdout.write(text) };
}

function services(reply: string | undefined): unknown[] | undefined {
  if (reply === undefined) return undefined;
  try {
    const parsed: unknown = JSON.parse(reply);
    const result = record(parsed) ? parsed.result : undefined;
    return record(result) && Array.isArray(result.services) ? result.services : undefined;
  } catch {
    return undefined;
  }
}

export async function runDoctor(args: string[], io?: DoctorIo): Promise<number> {
  if (args.some((arg) => arg !== "--json")) {
    console.error("action: run orch doctor [--json]");
    return 2;
  }
  const live = io ?? (await liveIo());
  const request = {
    jsonrpc: "2.0",
    id: 1,
    method: "daemon.fleet.doctor",
    params: { callerWorktree: live.worktree() },
  };
  const found = services(await live.remote(JSON.stringify(request)));
  if (found === undefined) {
    console.error(
      "action: no daemon answered; set preferences.daemon.mode to on or auto and run orch daemon --foreground",
    );
    return 1;
  }
  if (args.includes("--json")) {
    live.write(JSON.stringify({ services: found }) + "\n");
    return 0;
  }
  for (const entry of found) {
    if (!record(entry)) continue;
    const field = (value: unknown): string =>
      Array.from(JSON.stringify(String(value)), (char) => {
        const code = char.codePointAt(0) ?? 0;
        const raw =
          code === 0x7f || (code >= 0x80 && code <= 0x9f) || code === 0x2028 || code === 0x2029;
        return raw ? `\\u${code.toString(16).padStart(4, "0")}` : char;
      }).join("");
    live.write(
      `${field(entry.service)} pid=${field(entry.pid)} owner=${field(entry.ownerWorktree)} action=${field(entry.recommendedAction)}\n`,
    );
  }
  return 0;
}
