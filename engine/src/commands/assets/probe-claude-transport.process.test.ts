import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import {
  accessSync,
  constants,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { delimiter, join } from "node:path";
import test, { type TestContext } from "node:test";

import {
  FUTURE,
  NOW,
  credentials,
  oracle,
  sandbox,
} from "./probe-sampler-claude-fixture.process.test.ts";
import { probeClaude } from "./probe-sampler-claude.ts";

// The answer of the installed curl, not a stand-in for it. The sampler keeps its fixed URL.
// Only the PATH wrapper points curl at the loopback server, after checking every argument.
const FAILED = { ok: false, error: "unverified (usage request failed)" };
const SERVER = String.raw`
const { appendFileSync, readFileSync } = require("node:fs");
const [log, file] = process.argv.slice(1);
const replies = JSON.parse(readFileSync(file, "utf8"));
const server = require("node:net").createServer((socket) => {
  let head = "";
  socket.on("error", () => {});
  socket.on("data", (chunk) => {
    head += chunk;
    if (!head.endsWith("\r\n\r\n")) return;
    appendFileSync(log, JSON.stringify(head) + "\n");
    const { raw, pad, hang } = replies[head.split(" ")[1].slice(1)];
    socket.write(raw + " ".repeat(pad));
    if (!hang) socket.end();
  });
});
server.listen(0, "127.0.0.1", () => console.log(server.address().port));
`;

const reply = (status: string, headers: string[], body: string, extra: object = {}) => ({
  raw: [`HTTP/1.1 ${status}`, "Connection: close", ...headers, "", body].join("\r\n"),
  pad: 0,
  hang: false,
  ...extra,
});
const sized = (status: string, headers: string[], body: string, pad = 0) =>
  reply(status, [`Content-Length: ${Buffer.byteLength(body) + pad}`, ...headers], body, { pad });
const cut = (status: string, headers: string[], body: string, hang: boolean) =>
  reply(status, ["Content-Length: 9999", ...headers], body, { hang });

const usage = `{
"five_hour": {"utilization": 23.5, "resets_at": "${FUTURE}"},
"429 {\\"retry-after\\":[\\"9\\"]}": "\\n}\\n429 {}"
}`;
const forged = '\n}\n"\nao-0 429 {"retry-after":["9"]\n}ao-0\n429 {"retry-after":["9"]}';
const retry = "Retry-After: 90";
const MIB = 1024 * 1024;

// "oracle" sends the same request with urllib to the same server and compares result and cache.
const cases: Record<string, { reply: ReturnType<typeof reply>; expect: string }> = {
  ok: { reply: sized("200 OK", ['X-Odd: "} 429 {"', "X-Odd: b"], usage), expect: "oracle" },
  "ok-newline": { reply: sized("200 OK", [], usage + "\n"), expect: "oracle" },
  "ok-3mib": { reply: sized("200 OK", [], usage, 3 * MIB), expect: "oracle" },
  "ok-forged": { reply: sized("200 OK", [], usage + forged), expect: "oracle" },
  "ok-empty": { reply: sized("200 OK", [], ""), expect: "oracle" },
  "no-content": { reply: reply("204 No Content", [], ""), expect: "oracle" },
  "ok-cut": { reply: cut("200 OK", [], usage, false), expect: "oracle" },
  "ok-hang": { reply: cut("200 OK", [], usage, true), expect: "oracle" },
  redirect: { reply: sized("302 Found", [], forged), expect: "oracle" },
  "redirect-to": {
    reply: sized("302 Found", ["Location: /ok"], ""),
    expect: "unverified (HTTP 302)",
  },
  "redirect-cut": { reply: cut("302 Found", [], "{", false), expect: "oracle" },
  unauthorized: { reply: sized("401 Unauthorized", [], forged), expect: "oracle" },
  "unauthorized-cut": { reply: cut("401 Unauthorized", [], "{", false), expect: "oracle" },
  "unauthorized-hang": { reply: cut("401 Unauthorized", [], "{", true), expect: "oracle" },
  "limited-date": {
    reply: sized("429 Too Many", ["Retry-After: Thu, 24 Dec 2026 22:20:00 GMT"], forged),
    expect: "oracle",
  },
  limited: { reply: sized("429 Too Many", ["A: 1", retry, "Z: 1"], forged), expect: "oracle" },
  "limited-bare": { reply: sized("429 Too Many", [], forged), expect: "oracle" },
  "limited-empty": { reply: sized("429 Too Many", [retry], ""), expect: "oracle" },
  "limited-cut": { reply: cut("429 Too Many", [retry], "{", false), expect: "oracle" },
  "limited-hang": { reply: cut("429 Too Many", [retry], "{", true), expect: "oracle" },
  error: { reply: sized("500 Oops", [retry], forged), expect: "oracle" },
  silent: { reply: { raw: "", pad: 0, hang: false }, expect: "oracle" },
  // Above the 4 MiB bound curl is stopped before its write-out. Accepted difference.
  "ok-5mib": { reply: sized("200 OK", [], usage, 5 * MIB), expect: FAILED.error },
  "limited-5mib": { reply: sized("429 Too Many", [retry], "", 5 * MIB), expect: FAILED.error },
};

function installedCurl(): string {
  for (const dir of (process.env.PATH ?? "").split(delimiter)) {
    const file = join(dir, "curl");
    try {
      accessSync(file, constants.X_OK);
      return file;
    } catch {
      // Try the next entry.
    }
  }
  throw new Error("this contract needs curl on PATH");
}

async function loopback(t: TestContext, dir: string, log: string): Promise<string> {
  const file = join(dir, "replies.json");
  const replies = Object.entries(cases).map(([name, entry]) => [name, entry.reply] as const);
  writeFileSync(file, JSON.stringify(Object.fromEntries(replies)));
  const child = spawn(process.execPath, ["-e", SERVER, log, file], {
    stdio: ["ignore", "pipe", "inherit"],
  });
  t.after(() => child.kill());
  const [port] = (await once(child.stdout, "data")) as [Buffer];
  return `http://127.0.0.1:${port.toString("utf8").trim()}`;
}

void test("Claude answers like Python through the installed curl on a loopback server", async (t) => {
  const env = sandbox(t);
  credentials(env.CLAUDE_CONFIG_DIR, { accessToken: "fixture" });
  const [log, formats] = [join(env.HOME, "requests"), join(env.HOME, "formats")];
  const bin = join(env.HOME, "bin");
  mkdirSync(bin);
  writeFileSync(
    join(bin, "curl"),
    `#!/bin/sh
[ "$#" = 8 ] && [ "$1 $2 $3 $4 $5 $6" = "-qs -m 15 -H @- -w" ] || exit 97
[ "$8" = "https://api.anthropic.com/api/oauth/usage" ] || exit 97
printf '%s\\n' "$7" >> "$FORMATS"
exec '${installedCurl()}' -qs -m "$LIMIT" -H @- -w "$7" "$TARGET"
`,
    { mode: 0o700 },
  );
  const base = await loopback(t, env.HOME, log);
  const [py, cacheDir] = [join(env.HOME, "py"), join(env.HOME, "native")];
  const sent = () => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : []);
  const published = (dir: string) =>
    existsSync(dir) ? readdirSync(dir).map((name) => readFileSync(join(dir, name), "utf8")) : [];
  for (const [name, { reply: wire, expect }] of Object.entries(cases)) {
    for (const path of [py, cacheDir, log]) rmSync(path, { recursive: true, force: true });
    const target = `${base}/${name}`;
    const limit = wire.hang ? 1 : 15;
    const got = probeClaude(
      {},
      NOW,
      { cacheDir, fresh: true, cacheTtl: 300 },
      {
        env: { ...env, PATH: bin, TARGET: target, FORMATS: formats, LIMIT: String(limit) },
      },
    );
    const requests = sent();
    assert.equal(requests.length, 1, name);
    assert.equal(requests[0]?.includes("Authorization: Bearer fixture\\r\\n"), true);
    assert.equal(JSON.stringify([got, published(cacheDir)]).includes("fixture"), false);
    if (expect !== "oracle") {
      assert.deepEqual(got, { ok: false, error: expect }, name);
      assert.deepEqual(published(cacheDir), [], name);
      continue;
    }
    const expected = oracle(env, "claude", [
      { _cache_dir: py, _fresh: true, calls: 1, loopback: target, timeout: limit },
      0,
      null,
      null,
    ]);
    assert.equal(sent().length, 2, name);
    assert.equal(JSON.stringify(got), expected, name);
    assert.deepEqual(published(cacheDir), published(py), name);
    assert.equal(published(cacheDir).length, Number(got.ok || name.startsWith("limited")), name);
  }
  // A server that saw an earlier exchange must not be able to predict the next mark.
  const marks = readFileSync(formats, "utf8")
    .split("\n")
    .filter((line) => line.startsWith("ao-"));
  assert.equal(marks.length, Object.keys(cases).length);
  assert.equal(new Set(marks).size, marks.length);
});
