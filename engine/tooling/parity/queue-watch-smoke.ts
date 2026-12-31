// Smoke test of `queue-watch` in a built binary, offline: a fake `gh` first on PATH, a folder change
// waking the service, the kernel lock across a crash and a clean SIGTERM, under a temporary HOME.
//   node tooling/parity/queue-watch-smoke.ts <binary>
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

const HEAD = "a".repeat(40);
const pull = (number: number, labels: string[]) => ({
  number,
  state: "open",
  merged_at: null,
  html_url: `https://github.com/o/r/pull/${number}`,
  head: { sha: HEAD },
  labels: labels.map((name) => ({ name })),
});
const PULLS = [pull(1, ["land"]), pull(2, [])];
// `$0` finds the answers; a conditional request gets the 304 on which gh exits 1.
const GH = `#!/bin/sh
[ -z "$GH_TOKEN" ] || exit 9
case "$*" in
  *If-None-Match*) printf 'HTTP/2.0 304 Not Modified\\nEtag: "1"\\r\\n\\r\\n'; exit 1 ;;
  */pulls/2) body=2 ;;
  *) body=list ;;
esac
printf 'HTTP/2.0 200 OK\\nEtag: "1"\\r\\n\\r\\n'
cat "\${0%/*}/$body"
`;

async function until(what: string, done: () => boolean, ms = 20_000): Promise<void> {
  for (const end = Date.now() + ms; !done(); await delay(50))
    assert.ok(Date.now() < end, `queue-watch smoke: timed out waiting for ${what}`);
}

/** User and system time of a process, in hundredths of a second. */
function cpuTicks(pid: number | undefined): number {
  const fields = readFileSync(`/proc/${pid}/stat`, "utf8").split(") ")[1]?.split(" ") ?? [];
  return Number(fields[11]) + Number(fields[12]);
}

async function main(binary: string): Promise<void> {
  const home = mkdtempSync(join(tmpdir(), "ao-queue-watch-smoke-"));
  const dir = join(home, ".local/state/agent-orchestration/queue-watch");
  const bin = join(home, "bin");
  mkdirSync(bin);
  writeFileSync(join(bin, "gh"), GH, { mode: 0o755 });
  writeFileSync(join(bin, "list"), JSON.stringify(PULLS));
  writeFileSync(join(bin, "2"), JSON.stringify(PULLS[1]));
  const env = { HOME: home, PATH: `${bin}:/usr/bin:/bin`, GH_TOKEN: "inert" };
  const orch = (...args: string[]) =>
    spawnSync(binary, ["queue-watch", ...args], { env, encoding: "utf8", timeout: 60_000 });
  const add = (pr: string) => {
    const done = orch("add", pr, "--repo=o/r", `--head=${HEAD}`, "--thread=t", "--label=land");
    assert.equal(done.status, 0, done.stderr);
  };
  const start = () => {
    const args = ["queue-watch", "serve", "--interval", "120"];
    const child = spawn(binary, args, { env, stdio: "ignore" });
    const state = { exit: undefined as number | string | undefined };
    child.on("exit", (code, signal) => (state.exit = code ?? signal ?? "unknown"));
    return { child, state };
  };
  const status = (): string => orch("status").stdout;
  let service = start();
  try {
    add("1");
    await until("the first check", () => /running pid=\d+ last_ok=2/u.test(status()));
    assert.match(orch("serve", "--once").stderr, /already runs/u);
    // Far inside the 120 s interval, so only the folder watch can be what noticed it.
    add("2");
    await until("the notice of #2", () => status().includes("waiting for delivery: 1"));
    assert.deepEqual(readdirSync(join(dir, "watches")), ["o__r__1.json"]);

    const { pid } = service.child;
    rmSync(join(dir, "watches"), { recursive: true });
    const before = cpuTicks(pid);
    await delay(3_000);
    // A busy loop would use about 300.
    assert.ok(cpuTicks(pid) - before < 30, "the service spins without its watches folder");

    service.child.kill("SIGKILL");
    await until("the crash", () => service.state.exit === "SIGKILL");
    assert.match(status(), /unhealthy \(it ended without stopping cleanly\)/u);
    service = start();
    await until("the restart", () => /running pid=\d+ last_ok=2/u.test(status()));
    service.child.kill("SIGTERM");
    await until("the clean stop", () => service.state.exit !== undefined);
    assert.equal(service.state.exit, 0);
    assert.match(readFileSync(join(dir, "health.json"), "utf8"), /"stopped":true/u);
  } finally {
    service.child.kill("SIGKILL");
    rmSync(home, { recursive: true, force: true });
  }
  console.log("queue-watch smoke: passed");
}

const binary = process.argv[2];
assert.ok(binary !== undefined, "usage: queue-watch-smoke.ts <binary>");
await main(resolve(binary));
