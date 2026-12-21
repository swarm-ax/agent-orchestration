import assert from "node:assert/strict";
import test from "node:test";

import { runDoctor, type DoctorIo } from "./doctor-cli.ts";

const entry = { service: "daemon", ownerWorktree: "/w", pid: 7, recommendedAction: "reuse" };

function rig(reply: string | undefined) {
  const seen: { request: unknown[]; out: string[] } = { request: [], out: [] };
  const io: DoctorIo = {
    remote: (raw) => {
      seen.request.push(JSON.parse(raw));
      return Promise.resolve(reply);
    },
    worktree: () => "/w",
    write: (text) => seen.out.push(text),
  };
  return { io, seen };
}

await test("--json prints the daemon's ownership snapshot for the caller's worktree", async () => {
  const { io, seen } = rig(
    JSON.stringify({ jsonrpc: "2.0", id: 1, result: { services: [entry] } }),
  );
  assert.equal(await runDoctor(["--json"], io), 0);
  assert.deepEqual(seen.request, [
    { jsonrpc: "2.0", id: 1, method: "daemon.fleet.doctor", params: { callerWorktree: "/w" } },
  ]);
  assert.deepEqual(JSON.parse(seen.out.join("")), { services: [entry] });
});

await test("the text form prints one line per service", async () => {
  const { io, seen } = rig(
    JSON.stringify({ jsonrpc: "2.0", id: 1, result: { services: [entry] } }),
  );
  assert.equal(await runDoctor([], io), 0);
  assert.equal(seen.out.join(""), '"daemon" pid="7" owner="/w" action="reuse"\n');
});

await test("a missing or damaged daemon reply exits 1 with the next action", async () => {
  for (const reply of [undefined, "not json", '{"result":{}}']) {
    const { io, seen } = rig(reply);
    assert.equal(await runDoctor(["--json"], io), 1);
    assert.deepEqual(seen.out, []);
  }
});

await test("an unknown argument exits 2 before asking the daemon", async () => {
  const { io, seen } = rig(undefined);
  assert.equal(await runDoctor(["--fix"], io), 2);
  assert.deepEqual(seen.request, []);
});

await test("control characters in a service field cannot forge or erase output lines", async () => {
  const hostile = {
    ...entry,
    ownerWorktree: "/w\nfake pid=1 action=reuse\u001b[2J\u009b2J\u2028\u007f",
  };
  const { io, seen } = rig(
    JSON.stringify({ jsonrpc: "2.0", id: 1, result: { services: [hostile] } }),
  );
  assert.equal(await runDoctor([], io), 0);
  const text = seen.out.join("");
  assert.equal(text.split("\n").length, 2);
  for (const raw of ["\u001b", "\u009b", "\u2028", "\u007f"]) assert.ok(!text.includes(raw));
});
