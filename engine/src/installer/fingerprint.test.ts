import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";

import { TARGETS } from "./fields.ts";
import {
  PREDICATE_TYPE,
  resolveEngine,
  runResolve,
  signedStatement,
  skillFingerprint,
  TRUST,
} from "./fingerprint.ts";

const HASH = "5".repeat(64);
const MARKERS = ["b".repeat(16), "0a".repeat(8)];

function der(tag: number, ...parts: Uint8Array[]): Buffer {
  const body = Buffer.concat(parts);
  const { length } = body;
  const size =
    length < 128
      ? [length]
      : length < 256
        ? [0x81, length]
        : [0x82, length >> 8, length & 255];
  return Buffer.concat([Buffer.from([tag, ...size]), body]);
}
const hex = (text: string): Buffer => Buffer.from(text, "hex");
const keys = (namedCurve: string) => generateKeyPairSync("ec", { namedCurve });
const issuer = keys("P-384");
const leaf = keys("P-256");
const issuerKey = issuer.publicKey.export({ type: "spki", format: "pem" });
const trust = { issuerKey, signer: TRUST.signer };

const fulcioOid = (field: number) =>
  hex(`060a2b0601040183bf3001${field.toString(16).padStart(2, "0")}`);

type Certified = {
  san?: string;
  started?: string;
  oidc?: string;
  by?: typeof issuer;
  /** Replaces the DER of extension 18, to forge its length octets. */
  startedDer?: Buffer;
};
function certificate({
  san = TRUST.signer,
  started = TRUST.signer,
  oidc = "https://token.actions.githubusercontent.com",
  by = issuer,
  startedDer,
}: Certified): string {
  const algorithm = der(0x30, hex("06082a8648ce3d040303"));
  const name = der(0x30, der(0x31, der(0x30, hex("0603550403"), der(0x0c, Buffer.from("test")))));
  const time = (text: string) => der(0x17, Buffer.from(text));
  const fulcio = (field: number, text: string) =>
    der(0x30, fulcioOid(field), der(0x04, der(0x0c, Buffer.from(text))));
  const alternative = der(0x30, der(0x86, Buffer.from(san)));
  const extensions = [
    der(0x30, hex("0603551d11"), hex("0101ff"), der(0x04, alternative)),
    fulcio(8, oidc),
    startedDer === undefined ? fulcio(18, started) : der(0x30, fulcioOid(18), startedDer),
  ];
  const body = der(
    0x30,
    hex("a003020102020101"),
    algorithm,
    name,
    der(0x30, time("261228000000Z"), time("261228001000Z")),
    name,
    leaf.publicKey.export({ type: "spki", format: "der" }),
    der(0xa3, der(0x30, ...extensions)),
  );
  const signature = der(0x03, Buffer.from([0]), sign("sha384", body, by.privateKey));
  return der(0x30, body, algorithm, signature).toString("base64");
}

function attest(statement: object, certified: Certified = {}) {
  const payload = Buffer.from(JSON.stringify(statement));
  const type = "application/vnd.in-toto+json";
  const signed = Buffer.concat([
    Buffer.from(`DSSEv1 ${type.length} ${type} ${payload.length} `),
    payload,
  ]);
  return {
    verificationMaterial: { certificate: { rawBytes: certificate(certified) } },
    dsseEnvelope: {
      payload: payload.toString("base64"),
      payloadType: type,
      signatures: [{ sig: sign("sha256", signed, leaf.privateKey).toString("base64") }],
    },
  };
}

const assetOf = (target: string, hash = HASH) => ({
  url: `https://github.com/swarm-ax/agent-orchestration/releases/download/engine-src-${hash}/agent-orchestration-${target}`,
  sha256: createHash("sha256").update(target).digest("hex"),
  bytes: 4,
});
const content = (hash = HASH) => ({
  schema: 2,
  release_tag: `engine-src-${hash}`,
  source_hash: hash,
  head_sha: "a".repeat(40),
  merge_group_run_id: "1",
  assets: Object.fromEntries(TARGETS.map((target) => [target, assetOf(target, hash)])),
  node: assetOf("node.mjs", hash),
});

function skillFolder(t: TestContext) {
  const skill = mkdtempSync(join(tmpdir(), "fingerprint-"));
  t.after(() => rmSync(skill, { recursive: true, force: true }));
  mkdirSync(join(skill, "engine-changes"));
  writeFileSync(
    join(skill, "SKILL.md"),
    '---\nname: x\nmetadata:\n  version: "1.2.3"\n---\n\n  version: "9.9.9"\n',
  );
  for (const name of MARKERS) writeFileSync(join(skill, "engine-changes", name), "");
  const { fingerprint } = skillFingerprint(skill);
  const statement = (predicate: unknown = content(), subject = fingerprint) => ({
    _type: "https://in-toto.io/Statement/v1",
    subject: [{ name: "engine-identity", digest: { sha256: subject } }],
    predicateType: PREDICATE_TYPE,
    predicate,
  });
  return { skill, fingerprint, statement };
}

function answering(...bundles: unknown[]) {
  const urls: string[] = [];
  const fetch = (url: string) => {
    urls.push(url);
    return Promise.resolve(Response.json({ attestations: bundles.map((bundle) => ({ bundle })) }));
  };
  return { fetch, trust, urls };
}

await test("the fingerprint covers the version and the marker names only", (t) => {
  const { skill, fingerprint } = skillFolder(t);
  const expected = createHash("sha256").update(`1.2.3\n${"0a".repeat(8)}\n${"b".repeat(16)}\n`);
  assert.equal(fingerprint, expected.digest("hex"));
  writeFileSync(join(skill, "engine-changes", "README.md"), "");
  writeFileSync(join(skill, "engine-changes", "c".repeat(16)), "not empty");
  mkdirSync(join(skill, "engine-changes", "d".repeat(16)));
  writeFileSync(join(skill, "notes.md"), "edited");
  assert.equal(skillFingerprint(skill).fingerprint, fingerprint);
  writeFileSync(join(skill, "engine-changes", "e".repeat(16)), "");
  assert.notEqual(skillFingerprint(skill).fingerprint, fingerprint);
  rmSync(join(skill, "engine-changes"), { recursive: true });
  const bare = createHash("sha256").update("1.2.3\n").digest("hex");
  assert.equal(skillFingerprint(skill).fingerprint, bare);
});

await test("a real attestation of the publisher verifies with the pinned key and workflow", () => {
  const path = new URL("./fixtures/engine-publish-bundle.json", import.meta.url);
  const bundle = JSON.parse(readFileSync(path, "utf8")) as ReturnType<typeof attest>;
  const statement = signedStatement(bundle) as { predicateType: string } | undefined;
  assert.equal(statement?.predicateType, "https://slsa.dev/provenance/v1");
  assert.equal(signedStatement(bundle, trust), undefined);
  const branch = TRUST.signer.replace("heads/main", "heads/other");
  assert.equal(signedStatement(bundle, { ...TRUST, signer: branch }), undefined);
  bundle.dsseEnvelope.payload = Buffer.from("{}").toString("base64");
  assert.equal(signedStatement(bundle), undefined);
});

await test("a signed schema-2 manifest resolves to one row per target with one request", async (t) => {
  const { skill, fingerprint, statement } = skillFolder(t);
  const answer = answering(attest(statement()));
  const rows = await resolveEngine(skill, answer);
  const expected = TARGETS.map((target) => `1.2.3 ${target} ${assetOf(target).sha256} ${HASH}`);
  assert.deepEqual(rows.split("\n").slice(0, -1), expected.sort());
  assert.equal(answer.urls.length, 1);
  assert.equal(answer.urls[0]?.split("/").at(-1), `sha256:${fingerprint}?per_page=100`);
});

await test("every tampered, mismatched or missing manifest field is refused", async (t) => {
  const { skill, statement } = skillFolder(t);
  const target = "linux-x64-musl";
  const valid = content();
  const withAsset = (change: object) => ({
    ...valid,
    assets: { ...valid.assets, [target]: { ...assetOf(target), ...change } },
  });
  const cases: [string, unknown][] = [
    ["document", null],
    ["schema", { ...valid, schema: 1 }],
    ["schema", { ...valid, schema: undefined }],
    ["source_hash", { ...valid, source_hash: HASH.slice(1) }],
    ["source_hash", { ...valid, source_hash: undefined }],
    ["release_tag", { ...valid, source_hash: "6".repeat(64) }],
    ["release_tag", { ...valid, release_tag: "engine-v1.2.3" }],
    ["assets", { ...valid, assets: undefined }],
    [`assets.${target}`, { ...valid, assets: { "linux-x64-gnu": assetOf("linux-x64-gnu") } }],
    [`assets.${target}.sha256`, withAsset({ sha256: "0" })],
    [`assets.${target}.sha256`, withAsset({ sha256: undefined })],
    [`assets.${target}.bytes`, withAsset({ bytes: 0 })],
    [`assets.${target}.bytes`, withAsset({ bytes: undefined })],
    [`assets.${target}.url`, withAsset({ url: "https://example.test/agent-orchestration" })],
    [`assets.${target}.url`, withAsset({ url: assetOf(target, "6".repeat(64)).url })],
    [`assets.${target}.url`, withAsset({ url: assetOf("linux-x64-gnu").url })],
  ];
  for (const [field, predicate] of cases)
    await assert.rejects(
      resolveEngine(skill, answering(attest(statement(predicate)))),
      { reason: "error", message: `Invalid manifest field: ${field}` },
      field,
    );
});

await test("only the publisher on main, signing this fingerprint for one engine, is trusted", async (t) => {
  const { skill, statement } = skillFolder(t);
  const other =
    "https://github.com/swarm-ax/agent-orchestration/.github/workflows/x.yml@refs/heads/x";
  const good = attest(statement());
  const forged = [
    attest(statement(), { san: other }),
    attest(statement(), { started: other }),
    attest(statement(), { oidc: "https://issuer.example.test" }),
    attest(statement(), { by: keys("P-384") }),
    { ...good, dsseEnvelope: { ...good.dsseEnvelope, payloadType: "text/plain" } },
    {
      ...good,
      dsseEnvelope: {
        ...good.dsseEnvelope,
        payload: attest(statement(content("6".repeat(64)))).dsseEnvelope.payload,
      },
    },
    { dsseEnvelope: good.dsseEnvelope },
  ];
  for (const [index, bundle] of forged.entries())
    await assert.rejects(
      resolveEngine(skill, answering(bundle)),
      { reason: "provenance" },
      String(index),
    );
  const rows = await resolveEngine(skill, answering(...forged, good, good));
  assert.ok(rows.includes(HASH));
  const conflicting = attest(statement(content("6".repeat(64))));
  await assert.rejects(resolveEngine(skill, answering(good, conflicting)), {
    reason: "provenance",
  });
  const elsewhere = attest(statement(content(), "f".repeat(64)));
  await assert.rejects(resolveEngine(skill, answering(elsewhere)), { reason: "provenance" });
});

await test("exit 3 means no answer and exit 1 a refused one", async (t) => {
  const { skill, fingerprint, statement } = skillFolder(t);
  t.mock.method(console, "error", () => undefined);
  const written = t.mock.method(process.stdout, "write", () => true);
  const status = (fetch: () => Promise<Response>) =>
    runResolve([skill, fingerprint], { fetch, trust });
  assert.equal(await status(() => Promise.resolve(new Response("", { status: 404 }))), 3);
  assert.equal(await status(() => Promise.resolve(new Response("", { status: 403 }))), 3);
  assert.equal(await status(() => Promise.resolve(new Response("not JSON"))), 3);
  assert.equal(await status(() => Promise.reject(new Error("no network"))), 3);
  const provenance = attest({ ...statement(), predicateType: "https://slsa.dev/provenance/v1" });
  assert.equal(await runResolve([skill, fingerprint], answering(provenance)), 3);
  const forged = attest(statement(), { by: keys("P-384") });
  assert.equal(await runResolve([skill, fingerprint], answering(forged)), 1);
  const unasked = answering(attest(statement()));
  assert.equal(await runResolve([skill, HASH], unasked), 1);
  assert.deepEqual(unasked.urls, []);
  assert.equal(await runResolve([join(skill, "absent"), fingerprint], answering()), 1);
  assert.equal(written.mock.callCount(), 0);
  assert.equal(await runResolve([skill, fingerprint], answering(attest(statement()))), 0);
  assert.equal(written.mock.callCount(), 1);
});

await test("a signed statement needs the in-toto v1 type and the identity predicate type", async (t) => {
  const { skill, statement } = skillFolder(t);
  for (const _type of [undefined, "https://in-toto.io/Statement/v0.1", 1])
    await assert.rejects(
      resolveEngine(skill, answering(attest({ ...statement(), _type }))),
      { reason: "provenance" },
      String(_type),
    );
  // Without the identity predicate type a bundle is not an answer at all, so no row comes out.
  for (const predicateType of [undefined, `${PREDICATE_TYPE}0`, "https://slsa.dev/provenance/v1"])
    await assert.rejects(
      resolveEngine(skill, answering(attest({ ...statement(), predicateType }))),
      { reason: "offline" },
      String(predicateType),
    );
});

await test("Fulcio extensions match in DER short and long form, and only when well formed", () => {
  const workflow = "https://github.com/o/r/.github/workflows/w.yml@refs/heads/";
  const statement = { ok: true };
  // 125 is the last length with two short forms; 126 needs a long OCTET STRING, 128 two long forms.
  for (const length of [125, 126, 127, 128, 255, 256, 300]) {
    const signer = workflow.padEnd(length, "m");
    const bundle = attest(statement, { san: signer, started: signer });
    assert.deepEqual(signedStatement(bundle, { issuerKey, signer }), statement, String(length));
  }
  const signer = workflow.padEnd(200, "m");
  const value = Buffer.from(signer);
  const inner = der(0x0c, value);
  const forged: [string, Buffer][] = [
    ["truncated value", der(0x04, hex("0c81c8"), value.subarray(0, 199))],
    ["declared length too long", der(0x04, hex("0c81c9"), value)],
    ["declared length too short", der(0x04, hex("0c81c7"), value)],
    ["length truncated to its low octet", der(0x04, hex("0cc8"), value)],
    ["non-minimal length", der(0x04, hex("0c8200c8"), value)],
    ["missing length octet", der(0x04, hex("0c81"))],
    ["outer length too long", Buffer.concat([hex("0481cc"), inner])],
  ];
  for (const [name, startedDer] of forged) {
    const bundle = attest(statement, { san: signer, startedDer });
    assert.equal(signedStatement(bundle, { issuerKey, signer }), undefined, name);
  }
});
