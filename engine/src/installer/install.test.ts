import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";

import { pythonRegex } from "../parity/regex.ts";
import { install } from "./install.ts";
import { InstallError } from "./manifest.ts";

type Options = NonNullable<Parameters<typeof install>[1]>;
const TREE = "c".repeat(40);
const HOST = { platform: "linux", arch: "x64", glibc: "2.39" };
const digest = (text: string) => createHash("sha256").update(text).digest("hex");

function manifestFor(body: string, version = "1.0.0", extra: object = {}) {
  const url = `https://example.test/${version}/orch`;
  return {
    engine_version: version,
    release_tag: `engine-v${version}`,
    source_tree: TREE,
    assets: { "linux-x64-gnu": { url, sha256: digest(body), bytes: body.length } },
    ...extra,
  };
}

function sandbox(t: TestContext) {
  const root = fs.mkdtempSync(join(tmpdir(), "installer-"));
  const cache = join(root, "cache");
  t.after(() => {
    if (fs.existsSync(cache)) fs.chmodSync(cache, 0o700);
    fs.rmSync(root, { recursive: true, force: true });
  });
  let downloads = 0;
  const options = (body: string, version = "1.0.0", change: Options = {}): Options => ({
    env: { AO_BIN_CACHE_DIR: cache },
    host: HOST,
    fetch: () => {
      downloads++;
      return Promise.resolve(new Response(body));
    },
    selfCheck: () => ({ engine_version: version, source_tree: TREE }),
    ...change,
  });
  const run = (body: string, version = "1.0.0", change: Options = {}) =>
    install(manifestFor(body, version), options(body, version, change));
  const current = () => fs.readlinkSync(join(cache, "current"));
  const files = () =>
    fs.existsSync(cache)
      ? fs.readdirSync(cache, { recursive: true, encoding: "utf8" }).map((name) => name)
      : [];
  return { cache, options, run, current, files, downloads: () => downloads };
}

const redirectTo = (location: string) => new Response(null, { status: 302, headers: { location } });

await test("installs pinned musl when the GNU executable cannot start", async (t) => {
  const box = sandbox(t);
  const gnu = "#!/bin/sh\nexit 127\n";
  const musl = `#!/bin/sh\nprintf '%s\\n' '${JSON.stringify({ engine_version: "1.0.0", source_tree: TREE })}'\n`;
  const manifest = manifestFor(gnu);
  const muslAsset = { url: "https://example.test/musl", sha256: digest(musl), bytes: musl.length };
  const pins = `1.0.0 linux-x64-gnu ${digest(gnu)}\n1.0.0 linux-x64-musl ${muslAsset.sha256}\n`;
  const release = { ...manifest, assets: { ...manifest.assets, "linux-x64-musl": muslAsset } };
  const options: Options = {
    env: { AO_BIN_CACHE_DIR: box.cache },
    host: { ...HOST, glibc: "2.34" },
    pins,
    fetch: (url) => Promise.resolve(new Response(url === muslAsset.url ? musl : gnu)),
  };
  const result = await install(release, options);
  assert.equal(result.status, "installed", JSON.stringify(result));
  assert.equal(box.current(), `1.0.0/linux-x64-musl-${muslAsset.sha256.slice(0, 12)}`);
  const health: unknown = JSON.parse(
    fs.readFileSync(join(box.cache, "native.health.json"), "utf8"),
  );
  assert.ok(typeof health === "object" && health !== null && "target" in health);
  assert.equal(health.target, "linux-x64-musl");
  const cached = await install(release, { ...options, env: { ...options.env, AO_OFFLINE: "1" } });
  assert.equal(cached.status, "cached", JSON.stringify(cached));
});

function rejected(result: Awaited<ReturnType<typeof install>>, reason: string) {
  assert.equal(result.status, "fallback", JSON.stringify(result));
  assert.equal(result.reason, reason, result.detail);
  assert.notEqual(result.action, "");
  return result;
}

await test("installs a verified binary, activates it and reuses it without a download", async (t) => {
  const box = sandbox(t);
  const first = await box.run("one");
  assert.equal(first.status, "installed", JSON.stringify(first));
  const entry = `1.0.0/linux-x64-gnu-${digest("one").slice(0, 12)}`;
  assert.equal(first.path, join(box.cache, entry, "orch"));
  assert.equal(box.current(), entry);
  assert.equal(fs.readFileSync(join(box.cache, "current", "orch"), "utf8"), "one");
  assert.equal(fs.statSync(first.path).mode & 0o777, 0o755);
  assert.equal(fs.readFileSync(`${first.path}.verified`, "utf8"), digest("one") + "\n");
  assert.equal(fs.statSync(join(box.cache, "install.lock.sqlite")).mode & 0o777, 0o600);
  assert.equal((await box.run("one")).status, "cached");
  assert.equal(box.downloads(), 1);
  assert.equal((await box.run("two", "1.1.0")).status, "installed");
  assert.equal(box.current(), `1.1.0/linux-x64-gnu-${digest("two").slice(0, 12)}`);
  assert.equal((await box.run("one")).status, "cached");
  assert.equal(box.current(), entry);
  assert.ok(!box.files().some((name) => name.includes("orch.tmp.")));
});

await test("a rejected binary leaves current alone and writes no marker", async (t) => {
  const box = sandbox(t);
  await box.run("good");
  const before = box.current();
  const provenance = { provenance: "sha256:ref" };
  const seen: string[] = [];
  const events: string[] = [];
  const insecure = [
    "http://a.test/orch",
    "HTTP://a.test/orch",
    "ftp://a.test/orch",
    "file:///orch",
  ];
  const cases: [string, object, Options][] = [
    ["sha_mismatch", {}, { fetch: () => Promise.resolve(new Response("eviL")) }],
    ["sha_mismatch", {}, { fetch: () => Promise.resolve(new Response("evil, and longer")) }],
    ["skew", {}, { selfCheck: () => ({ engine_version: "2.0.0", source_tree: "d".repeat(40) }) }],
    ["skew", {}, { selfCheck: () => ({ engine_version: "1.0.0", source_tree: TREE }) }],
    ["skew", {}, { selfCheck: () => null }],
    [
      "provenance",
      provenance,
      {
        verifyProvenance: (_binary, reference) => {
          seen.push(reference);
          return Promise.reject(new Error("not attested"));
        },
      },
    ],
    ["provenance", {}, { verifyProvenance: () => undefined }],
    ...insecure.map((url): [string, object, Options] => [
      "offline",
      {},
      {
        fetch: () => {
          const body = new ReadableStream(
            {
              pull: () => void events.push(`read ${url}`),
              cancel: () => void events.push(`cancel ${url}`),
            },
            { highWaterMark: 0 },
          );
          const moved = { status: 302, headers: { location: url } };
          return Promise.resolve(new Response(body, moved));
        },
      },
    ]),
    ["offline", {}, { fetch: () => Promise.reject(new TypeError("fetch failed")) }],
    ["offline", {}, { fetch: () => Promise.resolve(new Response("", { status: 503 })) }],
  ];
  for (const [reason, extra, change] of cases) {
    const result = await install(
      manifestFor("evil", "2.0.0", extra),
      box.options("evil", "2.0.0", change),
    );
    assert.equal(rejected(result, reason).engine, "node");
    assert.equal(box.current(), before);
    const left = box.files().filter((name) => name.startsWith("2.0.0/") && name.includes("orch"));
    assert.deepEqual(left, [], reason);
  }
  assert.deepEqual(seen, ["sha256:ref"]);
  assert.deepEqual(
    events,
    insecure.map((url) => `cancel ${url}`),
  );
  assert.equal((await box.run("evil", "2.0.0")).status, "installed");
});

await test("the marker is written only after the rename and the directory fsync", async (t) => {
  const box = sandbox(t);
  const events: string[] = [];
  const { renameSync, fsyncSync } = fs;
  let failAt = -1;
  t.mock.method(fs, "renameSync", (from: string, to: string) => {
    renameSync(from, to);
    events.push(`rename ${to.slice(to.lastIndexOf("/") + 1)}`);
  });
  t.mock.method(fs, "fsyncSync", (fd: number) => {
    const kind = fs.fstatSync(fd).isDirectory() ? "dir" : "file";
    const marked = box.files().some((name) => name.endsWith("orch.verified"));
    if (events.push(`fsync ${kind} marked=${marked}`) === failAt) throw new Error("power loss");
    fsyncSync(fd);
  });
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
  failAt = 3;
  rejected(await box.run("one"), "error");
  const health = (marked: boolean) => [
    `fsync file marked=${marked}`,
    "rename native.health.json",
    `fsync dir marked=${marked}`,
  ];
  assert.deepEqual(events, [
    "fsync file marked=false",
    "rename orch",
    "fsync dir marked=false",
    ...health(false),
  ]);
  assert.ok(!box.files().some((name) => name.endsWith(".verified") || name === "current"));
  events.length = 0;
  failAt = -1;
  assert.equal((await box.run("one")).status, "installed");
  assert.deepEqual(events, [
    "fsync file marked=false",
    "rename orch",
    "fsync dir marked=false",
    "fsync file marked=false",
    "rename orch.verified",
    "fsync dir marked=true",
    "fsync dir marked=true",
    "rename current",
    "fsync dir marked=true",
    ...health(true),
  ]);
});

await test("a second install falls back at once while the first one downloads", async (t) => {
  const box = sandbox(t);
  const started = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<Response>();
  const first = box.run("one", "1.0.0", {
    fetch: () => {
      started.resolve();
      return gate.promise;
    },
  });
  await started.promise;
  for (const version of ["1.0.0", "2.0.0"]) rejected(await box.run("one", version), "lock_busy");
  assert.equal(box.downloads(), 0);
  gate.resolve(new Response("one"));
  assert.equal((await first).status, "installed");
  assert.equal((await box.run("one")).status, "cached");
});

await test("read-only caches, offline hosts and unsupported hosts get a visible descriptor", async (t) => {
  const box = sandbox(t);
  const offline = { env: { AO_BIN_CACHE_DIR: box.cache, AO_OFFLINE: "1" } };
  rejected(await box.run("one", "1.0.0", offline), "offline");
  assert.equal(box.downloads(), 0);
  fs.chmodSync(box.cache, 0o555);
  const lock = join(box.cache, "install.lock.sqlite");
  const denied = async () => rejected(await box.run("one", "1.1.0"), "sandbox").detail;
  assert.match(await denied(), pythonRegex("EACCES.*mkdir"));
  fs.truncateSync(lock);
  assert.match(await denied(), pythonRegex("database"));
  fs.chmodSync(box.cache, 0o700);
  fs.rmSync(lock);
  fs.chmodSync(box.cache, 0o555);
  assert.match(await denied(), pythonRegex("EACCES.*open"));
  const windows = { host: { platform: "win32", arch: "x64" } };
  assert.equal(rejected(await box.run("one", "1.0.0", windows), "unsupported").engine, "none");
  const musl = { host: { platform: "linux", arch: "x64" } };
  assert.equal(rejected(await box.run("one", "1.0.0", musl), "unsupported").engine, "node");
  rejected(await install({}, box.options("one")), "error");
});

await test("a corrupt cached binary is never kept and is downloaded again", async (t) => {
  const box = sandbox(t);
  const first = await box.run("one");
  assert.equal(first.status, "installed");
  fs.writeFileSync(first.path, "bad");
  const down = { fetch: () => Promise.reject(new Error("down")) };
  rejected(await box.run("one", "1.0.0", down), "offline");
  assert.ok(!fs.existsSync(first.path));
  assert.equal((await box.run("one")).status, "installed");
  assert.equal(fs.readFileSync(first.path, "utf8"), "one");
});

await test("AO_RELEASE_BASE_URL replaces the host of the download, not its pin", async (t) => {
  const box = sandbox(t);
  const seen: string[] = [];
  const from = (AO_RELEASE_BASE_URL: string, body = "one"): Options => ({
    env: { AO_BIN_CACHE_DIR: box.cache, AO_RELEASE_BASE_URL },
    fetch: (url) => {
      seen.push(url);
      return Promise.resolve(new Response(body));
    },
  });
  for (const base of [
    "http://mirror.test",
    "https://user:pw@mirror.test",
    "https://mirror.test/?token=x",
    "https://mirror.test/#x",
    "file:///srv",
    "mirror",
  ]) {
    const { detail } = rejected(await box.run("one", "1.0.0", from(base)), "error");
    assert.ok(!detail.includes(base), detail);
  }
  assert.deepEqual(seen, []);
  rejected(await box.run("one", "1.0.0", from("https://mirror.test/ao//", "evil")), "sha_mismatch");
  assert.equal((await box.run("one", "1.0.0", from("http://127.0.0.1:9/"))).status, "installed");
  assert.deepEqual(seen, [
    "https://mirror.test/ao/engine-v1.0.0/orch",
    "http://127.0.0.1:9/engine-v1.0.0/orch",
  ]);
});

await test("each redirect target is checked before it is requested", async (t) => {
  const box = sandbox(t);
  const local = "http://127.0.0.1:9";
  const follow = async (base: string, hops: string[]) => {
    const seen: string[] = [];
    const result = await box.run("one", "1.0.0", {
      env: { AO_BIN_CACHE_DIR: box.cache, AO_RELEASE_BASE_URL: base },
      fetch: (url) => {
        const next = hops[seen.push(url) - 1];
        return Promise.resolve(next === undefined ? new Response("one") : redirectTo(next));
      },
    });
    fs.rmSync(box.cache, { recursive: true });
    return { result, seen: seen.slice(1) };
  };
  for (const [base, hops, requested] of [
    ["", ["https://cdn.test/a", "b?c=d"], ["https://cdn.test/a", "https://cdn.test/b?c=d"]],
    [local, ["/next", "http://[::1]:8/x"], [`${local}/next`, "http://[::1]:8/x"]],
    [local, ["https://cdn.test/a"], ["https://cdn.test/a"]],
  ] as const) {
    const { result, seen } = await follow(base, [...hops]);
    assert.equal(result.status, "installed", JSON.stringify(result));
    assert.deepEqual(seen, requested);
  }
  for (const [base, hops] of [
    ["", [`${local}/x`]],
    [local, ["http://169.254.169.254/x?token=y"]],
    [local, ["file:///etc/passwd"]],
    [local, ["http://["]],
    [local, ["https://cdn.test/a", `${local}/x`]],
  ] as const) {
    const { result, seen } = await follow(base, [...hops]);
    const { detail } = rejected(result, "offline");
    assert.deepEqual(seen, hops.slice(0, -1));
    assert.ok(detail.includes("redirect to a disallowed URL"), detail);
    assert.ok(!detail.includes("token="), detail);
  }
  const loop = await follow("", Array<string>(20).fill("https://cdn.test/a"));
  assert.ok(rejected(loop.result, "offline").detail.includes("more than 5 redirects"));
  assert.equal(loop.seen.length, 5);
});

await test("an oversized download stops at the pinned size", async (t) => {
  const box = sandbox(t);
  let pulls = 0;
  const body = new ReadableStream<Uint8Array>(
    {
      pull: (controller) => {
        pulls++;
        controller.enqueue(new Uint8Array(2));
      },
    },
    { highWaterMark: 0 },
  );
  const change = { fetch: () => Promise.resolve(new Response(body)) };
  rejected(await box.run("one", "1.0.0", change), "sha_mismatch");
  assert.equal(pulls, 2);
});

await test("a directory at current.blocked does not stop a demotion or an activation", async (t) => {
  const box = sandbox(t);
  await box.run("one");
  const active = box.current();
  const blocked = join(box.cache, "current.blocked");
  const refuse = {
    selfCheck: () => {
      throw new InstallError("blocked", "refused");
    },
  };
  fs.mkdirSync(join(blocked, "inner"), { recursive: true });
  rejected(await box.run("one", "1.0.0", refuse), "blocked");
  assert.equal(fs.readlinkSync(blocked), active);
  fs.rmSync(blocked);
  fs.mkdirSync(join(blocked, "inner"), { recursive: true });
  assert.equal((await box.run("one")).status, "cached");
  assert.ok(!fs.existsSync(blocked));
});

await test("a link inside the cache is never written through", async (t) => {
  const box = sandbox(t);
  const outside = join(box.cache, "..", "outside");
  fs.mkdirSync(outside);
  fs.mkdirSync(box.cache, { mode: 0o700 });
  fs.symlinkSync(outside, join(box.cache, "1.0.0"));
  const entry = `linux-x64-gnu-${digest("one").slice(0, 12)}`;
  fs.mkdirSync(join(outside, entry));
  rejected(await box.run("one"), "error");
  assert.deepEqual(fs.readdirSync(outside), [entry]);
  fs.rmdirSync(join(outside, entry));
  fs.rmSync(join(box.cache, "1.0.0"));
  fs.mkdirSync(join(box.cache, "1.0.0"));
  fs.symlinkSync(outside, join(box.cache, "1.0.0", entry));
  rejected(await box.run("one"), "error");
  assert.ok(fs.lstatSync(join(box.cache, "1.0.0", entry)).isSymbolicLink());
  fs.rmSync(join(box.cache, "1.0.0"), { recursive: true });
  fs.mkdirSync(join(box.cache, "current"));
  rejected(await box.run("one"), "error");
  assert.deepEqual(fs.readdirSync(outside), []);
  assert.equal(box.downloads(), 0);
});
