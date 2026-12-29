import assert from "node:assert/strict";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";

import pinned from "../../../contracts/swarmready-tools.json" with { type: "json" };
import { TARGETS } from "../../installer/fields.ts";
import { sha256 } from "../../installer/files.ts";
import { fakeSigstore } from "../../installer/sigstore-fakes.test.ts";
import { locateSwarmready, type LocateOptions, type SwarmreadyPin } from "./swarmready-bin.ts";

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
