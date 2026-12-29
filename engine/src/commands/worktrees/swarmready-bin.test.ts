import assert from "node:assert/strict";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";

import pinned from "../../../contracts/swarmready-tools.json" with { type: "json" };
import { TARGETS } from "../../installer/fields.ts";
import { sha256 } from "../../installer/files.ts";
import { fakeSigstore } from "../../installer/sigstore-fakes.test.ts";
import {
  locateSwarmready,
  swarmreadyHost,
  type LocateOptions,
  type SwarmreadyPin,
} from "./swarmready-bin.ts";

const BYTES = Buffer.from("#!/bin/sh\nexit 0\n");
const DIGEST = sha256(BYTES);
const HOST = { platform: "linux", arch: "x64", glibc: "2.40" };
const PIN: SwarmreadyPin = {
  ...pinned,
  assets: { "linux-x64-gnu": { name: "swarmready-x", bytes: BYTES.length, sha256: DIGEST } },
};
const SIGNER = `https://github.com/${PIN.signerWorkflow}@refs/tags/${PIN.tag}`;
const fake = fakeSigstore();

function scratch(t: TestContext) {
  const dir = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), "swarmready-bin-")));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const env: NodeJS.ProcessEnv = { HOME: dir, XDG_CACHE_HOME: join(dir, "cache"), PATH: "" };
  const cache = join(dir, "cache/agent-orchestration/swarmready", PIN.version, "linux-x64-gnu");
  return { dir, env, cache, binary: join(cache, "swarmready") };
}

function executable(path: string, bytes: string | Uint8Array = "#!/bin/sh\n"): string {
  fs.mkdirSync(join(path, ".."), { recursive: true });
  fs.writeFileSync(path, bytes);
  fs.chmodSync(path, 0o755);
  return path;
}

/** An npm global install: a `swarmready` link to `dist/cli.js` of the package. */
function npmInstall(dir: string, version: string): string {
  const root = join(dir, `npm-${version}`);
  const cli = executable(join(root, "dist/cli.js"));
  const bin = { swarmready: "dist/cli.js" };
  const manifest = { name: "@swarm-ax/swarmready-tools", version, bin };
  fs.writeFileSync(join(root, "package.json"), JSON.stringify(manifest));
  fs.mkdirSync(join(root, "bin"));
  fs.symlinkSync(cli, join(root, "bin/swarmready"));
  return join(root, "bin");
}

type Served = { bytes?: Uint8Array; signer?: string; subject?: string; status?: number };

function server({ bytes = BYTES, signer = SIGNER, subject = DIGEST, status = 200 }: Served = {}) {
  const urls: string[] = [];
  const statement = {
    _type: "https://in-toto.io/Statement/v1",
    predicateType: "https://slsa.dev/provenance/v1",
    subject: [{ name: "swarmready-x", digest: { sha256: subject } }],
  };
  const bundle = fake.attest(statement, { san: signer, started: signer });
  const get = (url: string) => {
    urls.push(url);
    const api = url.startsWith("https://api.github.com/");
    const body = api ? JSON.stringify({ attestations: [{ bundle }] }) : Buffer.from(bytes);
    return Promise.resolve(new Response(body, { status }));
  };
  return { urls, get };
}

const locate = (env: NodeJS.ProcessEnv, options: Partial<LocateOptions> = {}) =>
  locateSwarmready({
    mode: "manual",
    env,
    host: HOST,
    pin: PIN,
    trust: fake.trust,
    fetch: () => Promise.reject(new Error("the test allows no network")),
    ...options,
  });

async function reasonOf(found: ReturnType<typeof locate>): Promise<string> {
  const result = await found;
  assert.ok(!result.ok);
  return result.reason;
}

void test("the shipped pin names one complete asset for each target", () => {
  assert.deepEqual(Object.keys(pinned.assets).sort(), [...TARGETS].sort());
  for (const [target, asset] of Object.entries(pinned.assets)) {
    assert.equal(asset.name, `swarmready-tools-${target}`);
    assert.equal(asset.sha256.length, 64);
    assert.ok(asset.bytes > 0);
  }
  assert.equal(pinned.tag, `tools-v${pinned.version}`);
  // 0.14.2 keeps unverified removals out of the advisory cache, so no older release may run.
  assert.equal(pinned.version, "0.14.2");
  assert.equal(pinned.minVersion, "0.14.2");
});

void test("a download is verified, installed atomically with 0755 and then cached", async (t) => {
  const { env, cache, binary } = scratch(t);
  const served = server();
  assert.deepEqual(await locate(env, { fetch: served.get }), {
    ok: true,
    path: binary,
    source: "download",
  });
  assert.equal(served.urls.length, 2);
  assert.equal(fs.statSync(binary).mode & 0o777, 0o755);
  assert.deepEqual(fs.readdirSync(cache), ["swarmready"]);
  for (const extra of [{ AO_OFFLINE: "1" }, { AO_SWARMREADY_AUTO_INSTALL: "0" }])
    assert.deepEqual(await locate({ ...env, ...extra }), {
      ok: true,
      path: binary,
      source: "cache",
    });
});

void test("a changed cached file is not used", async (t) => {
  const { env, binary } = scratch(t);
  executable(binary, "changed");
  assert.equal(await reasonOf(locate({ ...env, AO_OFFLINE: "1" })), "offline");
  const found = await locate(env, { fetch: server().get });
  assert.ok(found.ok && found.source === "download");
  assert.deepEqual(fs.readFileSync(binary), BYTES);
});

void test("a rejected download leaves no file", async (t) => {
  const { env, binary } = scratch(t);
  const same = Buffer.from(BYTES).fill("x");
  const cases: [Served, string][] = [
    [{ bytes: same }, "sha_mismatch"],
    [{ bytes: Buffer.concat([BYTES, BYTES]) }, "sha_mismatch"],
    [{ signer: `${SIGNER}-other` }, "provenance"],
    [{ subject: sha256(same) }, "provenance"],
    [{ status: 404 }, "offline"],
  ];
  for (const [served, reason] of cases) {
    assert.equal(await reasonOf(locate(env, { fetch: server(served).get })), reason);
    assert.equal(fs.existsSync(binary), false);
  }
});

void test("offline and disabled auto-install send no request", async (t) => {
  const { env } = scratch(t);
  const served = server();
  const offline = { ...env, AO_OFFLINE: "1" };
  assert.equal(await reasonOf(locate(offline, { fetch: served.get })), "offline");
  const disabled = { ...env, AO_SWARMREADY_AUTO_INSTALL: "0" };
  assert.equal(await reasonOf(locate(disabled, { fetch: served.get })), "blocked");
  assert.deepEqual(served.urls, []);
});

void test("a failure is one action line when manual and a note when automatic", async (t) => {
  const { env } = scratch(t);
  for (const [mode, prefix] of [
    ["manual", "action: "],
    ["auto", "note: "],
  ] as const) {
    const found = await locate(env, { mode });
    assert.ok(!found.ok && found.message.startsWith(prefix));
    assert.ok(!found.message.includes("\n"));
  }
});

void test("AO_SWARMREADY_BIN wins, and a bad one does not fall through", async (t) => {
  const { dir, env } = scratch(t);
  const chosen = executable(join(dir, "chosen"));
  const PATH = npmInstall(dir, "9.0.0");
  assert.deepEqual(await locate({ ...env, PATH, AO_SWARMREADY_BIN: chosen }), {
    ok: true,
    path: chosen,
    source: "env",
    unverified: true,
  });
  const old = join(npmInstall(dir, "0.14.1"), "swarmready");
  assert.equal(await reasonOf(locate({ ...env, PATH, AO_SWARMREADY_BIN: old })), "skew");
  for (const AO_SWARMREADY_BIN of [join(dir, "absent"), "chosen", dir])
    assert.equal(await reasonOf(locate({ ...env, PATH, AO_SWARMREADY_BIN })), "error");
});

void test("PATH needs a known version that is recent enough", async (t) => {
  const { dir, env } = scratch(t);
  const unknown = join(dir, "unknown");
  executable(join(unknown, "swarmready"));
  const skipped = [unknown, npmInstall(dir, "0.14.1"), npmInstall(dir, "0.14.2-rc.1")];
  const newer = npmInstall(dir, "0.15.0");
  const pinnedCopy = join(dir, "standalone");
  executable(join(pinnedCopy, "swarmready"), BYTES);
  for (const good of [newer, npmInstall(dir, "0.14.2"), pinnedCopy])
    assert.deepEqual(await locate({ ...env, PATH: [...skipped, good].join(":") }), {
      ok: true,
      path: join(good, "swarmready"),
      source: "path",
    });
  assert.equal(await reasonOf(locate({ ...env, PATH: skipped.join(":") })), "offline");
});

void test("PATH skips a sibling of the declared npm entry point", async (t) => {
  const { dir, env } = scratch(t);
  const root = dirname(npmInstall(dir, "9.0.0"));
  const other = join(dir, "other");
  fs.mkdirSync(other);
  fs.symlinkSync(executable(join(root, "dist/other.js")), join(other, "swarmready"));
  assert.equal(await reasonOf(locate({ ...env, PATH: other, AO_OFFLINE: "1" })), "offline");
});

const UNPINNED = { platform: "darwin", arch: "x64" };

void test("AO_SWARMREADY_BIN works on a host without a pinned binary", async (t) => {
  const { dir, env } = scratch(t);
  const chosen = executable(join(dir, "chosen"));
  assert.deepEqual(await locate({ ...env, AO_SWARMREADY_BIN: chosen }, { host: UNPINNED }), {
    ok: true,
    path: chosen,
    source: "env",
    unverified: true,
  });
});

void test("an npm install on PATH works on a host without a pinned binary", async (t) => {
  const { dir, env } = scratch(t);
  const bin = npmInstall(dir, PIN.version);
  assert.deepEqual(await locate({ ...env, PATH: bin }, { host: UNPINNED }), {
    ok: true,
    path: join(bin, "swarmready"),
    source: "path",
  });
});

void test("a host without a pinned binary is unsupported", async (t) => {
  const { env } = scratch(t);
  executable(join(env.HOME ?? "", "unknown/swarmready"));
  const PATH = join(env.HOME ?? "", "unknown");
  const found = locate({ ...env, PATH }, { host: UNPINNED });
  assert.equal(await reasonOf(found), "unsupported");
});

/** A little-endian ELF64 with a `PT_NOTE` and, unless static, a `PT_INTERP` segment. */
function elf(interpreter?: string, note = ""): Buffer {
  const segments: [number, string][] = [[4, note]];
  if (interpreter !== undefined) segments.push([3, `${interpreter}\0`]);
  const table = 64 + 56 * segments.length;
  const head = Buffer.alloc(table);
  head.write("\x7fELF\x02\x01", "latin1");
  head.writeBigUInt64LE(64n, 32);
  head.writeUInt16LE(56, 54);
  head.writeUInt16LE(segments.length, 56);
  let offset = table;
  segments.forEach(([type, text], index) => {
    const at = 64 + 56 * index;
    head.writeUInt32LE(type, at);
    head.writeBigUInt64LE(BigInt(offset), at + 8);
    head.writeBigUInt64LE(BigInt(text.length), at + 32);
    offset += text.length;
  });
  return Buffer.concat([head, Buffer.from(segments.map(([, text]) => text).join(""), "latin1")]);
}

/** A host described by the bytes of its programs and the files that exist. */
function libcOf(programs: Record<string, Buffer>, files: string[] = [], arch = "x64") {
  const probe = {
    read: (path: string) => programs[path],
    exists: (path: string) => files.includes(path),
  };
  return swarmreadyHost("linux", arch, probe).glibc === undefined ? "musl" : "gnu";
}

void test("the libc is the one the system's programs ask for", () => {
  const fhs = "/lib64/ld-linux-x86-64.so.2";
  const musl = "/lib/ld-musl-x86_64.so.1";
  // Non-FHS glibc: no loader at the usual path.
  assert.equal(libcOf({ "/bin/sh": elf("/nix/store/x-glibc/lib/ld-linux-x86-64.so.2") }), "gnu");
  // musl beside a compatibility glibc loader, without the Alpine marker.
  assert.equal(libcOf({ "/bin/sh": elf(musl) }, [fhs]), "musl");
  // Only the interpreter counts, not a loader name elsewhere in the file.
  assert.equal(libcOf({ "/bin/sh": elf(fhs, musl) }), "gnu");
  // A static shell names none: the next program does.
  const next = elf("/lib/ld-musl-aarch64.so.1");
  assert.equal(
    libcOf({ "/bin/sh": elf(undefined, fhs), "/usr/bin/env": next }, [], "arm64"),
    "musl",
  );
  assert.equal(libcOf({ "/bin/sh": Buffer.from(`#!${musl}\n`) }, [fhs]), "gnu");
  assert.equal(libcOf({ "/bin/sh": elf(fhs).subarray(0, 80) }), "musl");
  assert.equal(libcOf({}, [fhs]), "gnu");
  assert.equal(libcOf({}, [fhs, "/etc/alpine-release"]), "musl");
  assert.equal(libcOf({}), "musl");
});

void test("a wrong AO_SWARMREADY_TARGET is refused before any local binary", async (t) => {
  const { dir, env } = scratch(t);
  const chosen = executable(join(dir, "chosen"));
  const PATH = npmInstall(dir, PIN.version);
  const wrong = { ...env, AO_SWARMREADY_TARGET: "darwin-arm64" };
  for (const local of [{ PATH }, { AO_SWARMREADY_BIN: chosen }])
    assert.equal(await reasonOf(locate({ ...wrong, ...local })), "unsupported");
});

void test("AO_SWARMREADY_TARGET picks a pinned target of this platform", async (t) => {
  const { env } = scratch(t);
  const asset = PIN.assets["linux-x64-gnu"];
  assert.ok(asset !== undefined);
  const pin = { ...PIN, assets: { "linux-x64-gnu": asset, "linux-x64-musl": asset } };
  const chosen = { ...env, AO_SWARMREADY_TARGET: "linux-x64-musl" };
  const found = await locate(chosen, { pin, fetch: server().get });
  assert.ok(found.ok && found.path.includes("/linux-x64-musl/"), JSON.stringify(found));
  for (const AO_SWARMREADY_TARGET of ["linux-arm64-gnu", "darwin-arm64", "linux-x64"]) {
    const wrong = await locate({ ...env, AO_SWARMREADY_TARGET }, { pin });
    assert.ok(!wrong.ok && wrong.reason === "unsupported", AO_SWARMREADY_TARGET);
    assert.ok(wrong.message.includes("linux-x64-gnu, linux-x64-musl"), wrong.message);
  }
});
