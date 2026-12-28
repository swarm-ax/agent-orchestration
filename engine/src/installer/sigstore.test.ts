import assert from "node:assert/strict";
import { X509Certificate } from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";

import { pythonRegex } from "../parity/regex.ts";
import { signedStatement } from "./fingerprint.ts";
import { TRUST, type Trust } from "./sigstore-anchors.ts";
import {
  CA,
  certificate,
  CODE_SIGNING,
  CRITICAL,
  der,
  digest,
  extension,
  fakeSigstore,
  fulcio,
  hex,
  keys,
  LOGGED,
  type Bundle,
  type Certified,
  type Logged,
} from "./sigstore-fakes.test.ts";

const KEY_HINT = pythonRegex("(— \\S+ )....");
const STATEMENT = { ok: true };
const fake = fakeSigstore();
const other = fakeSigstore();
const { trust } = fake;
const attest = (certified?: Certified, logged?: Logged) =>
  fake.attest(STATEMENT, certified, logged);

function refused(bundle: unknown, message: string, why = message, by: Trust = trust): void {
  assert.throws(() => signedStatement(bundle, by), { reason: "provenance", message }, why);
}
function changed(
  edit: (bundle: Bundle, entry: Bundle["verificationMaterial"]["tlogEntries"][0]) => void,
) {
  const bundle = attest();
  const [entry] = bundle.verificationMaterial.tlogEntries;
  assert.ok(entry);
  edit(bundle, entry);
  return bundle;
}
const real = (name: string) =>
  JSON.parse(readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8")) as Bundle;

const WRONG_LEAF = "The signing certificate is not signed by the pinned Fulcio intermediate";
const WRONG_ROOT = "The Fulcio intermediate is not signed by the pinned root";
const NOT_VALID = "The signing certificate was not valid when the log recorded the signature";
const WRONG_PROOF = "The inclusion proof does not lead to the signed root";
const WRONG_TREE = "The checkpoint is for another tree than the inclusion proof";
const WRONG_CHECKPOINT = "The checkpoint is not signed by the pinned Rekor key";
const WRONG_PROMISE = "The signed entry timestamp is not from the pinned Rekor key";
const BAD_DER = "A certificate is not strict DER";
const MALFORMED = "The bundle is malformed";

await test("the trust anchors are the Sigstore public-good root, intermediate and log key", () => {
  const print = (text: string) => digest(Buffer.from(text, "base64")).toString("hex");
  assert.deepEqual(
    [print(TRUST.root), print(TRUST.intermediate), print(TRUST.logKey)],
    [
      "3ba7b6cc4e95469d4d334b49cb257ad8537076fa84b0ca87ff4ecfe6a54680c1",
      "15d795348226b4649f750f5802592c393bee7cc53c3b86982175b7ad087efe47",
      "c0d23d6ad406973f9559f3ba2d1ca01f84147d8ffc5b8445c224f98b9591801d",
    ],
  );
  const readme = readFileSync(new URL("./README.md", import.meta.url), "utf8");
  for (const value of [TRUST.root, TRUST.intermediate, TRUST.logKey])
    assert.ok(readme.includes(print(value)));
  assert.equal(
    TRUST.signer,
    "https://github.com/swarm-ax/agent-orchestration/.github/workflows/engine-publish.yml@refs/heads/main",
  );
  assert.ok(Object.keys(TRUST).length === 4);
});

await test("a real logged bundle verifies with the pinned anchors only", () => {
  const bundle = real("engine-publish-tlog-bundle.json");
  const statement = signedStatement(bundle) as { predicateType: string };
  assert.equal(statement.predicateType, "https://slsa.dev/provenance/v1");
  refused(bundle, WRONG_LEAF, "fake anchors");
  refused(bundle, WRONG_ROOT, "fake root", { ...TRUST, root: trust.root });
  refused(bundle, "The log entry is not from the pinned Rekor log", "fake log", {
    ...TRUST,
    logKey: trust.logKey,
  });
  refused(
    real("engine-publish-bundle.json"),
    "The bundle has no transparency log entry",
    "",
    TRUST,
  );
});

await test("a good bundle verifies at every place of small trees", () => {
  for (let size = 1; size <= 9; size += 1)
    for (let index = 0; index < size; index += 1)
      assert.deepEqual(
        signedStatement(attest({}, { size, index }), trust),
        STATEMENT,
        `${index} of ${size}`,
      );
});

await test("each link of the chain must lead to the pinned root", () => {
  refused(attest(), WRONG_ROOT, "wrong root", { ...trust, root: other.trust.root });
  refused(attest(), WRONG_ROOT, "wrong intermediate", {
    ...trust,
    intermediate: other.trust.intermediate,
  });
  refused(other.attest(STATEMENT), WRONG_LEAF, "another chain");
  refused(attest({ by: keys("P-384") }), WRONG_LEAF, "leaf not signed by the intermediate");
  // A second intermediate of the pinned root is not the pinned one, even with the same name.
  refused(attest({ by: fake.keys.root }), WRONG_LEAF, "leaf signed by the root");
  const forged = (subject: string, extensions: readonly Buffer[]) =>
    certificate({
      subject,
      key: fake.keys.intermediate,
      issuer: "root",
      by: fake.keys.root,
      extensions,
    }).toString("base64");
  refused(attest(), WRONG_LEAF, "issuer without the CA flag", {
    ...trust,
    intermediate: forged("intermediate", [CODE_SIGNING]),
  });
  const ca = der(0x30, hex("0603551d13"), hex("0101ff"), der(0x04, hex("30030101ff")));
  refused(attest(), WRONG_LEAF, "issuer with another name", {
    ...trust,
    intermediate: forged("renamed", [ca]),
  });
});

await test("the certificate must name the publisher and be for code signing", () => {
  refused(attest({ san: "https://x.test" }), "The certificate names another workflow");
  refused(attest({ started: "https://x.test" }), "Another workflow started the signing run");
  refused(attest({ oidc: "https://x.test" }), "The certificate names another token issuer");
  const purpose = "The signing certificate is not for code signing";
  refused(attest({ usage: [] }), purpose, "no extended key usage");
  const ca = der(0x30, hex("0603551d13"), hex("0101ff"), der(0x04, hex("30030101ff")));
  refused(attest({ extra: [ca] }), purpose, "a CA certificate");
  const signer = [extension("551d0f", hex("03020284"), CRITICAL)];
  refused(attest({ keyUsage: signer, extra: [ca] }), purpose, "a CA that may sign certificates");
});

/** The anchors with one pinned certificate issued again by the fake root. */
function pinning(
  anchor: "root" | "intermediate",
  change: Partial<Parameters<typeof certificate>[0]>,
) {
  const issued = { subject: anchor, issuer: "root", by: fake.keys.root, extensions: CA };
  const pinned = certificate({ ...issued, key: fake.keys[anchor], ...change });
  return { ...trust, [anchor]: pinned.toString("base64") };
}

await test("no certificate may hold a critical extension that is not understood", () => {
  const unknown = "has an unknown critical extension";
  const flag = "has an invalid critical flag";
  const value = hex("0500");
  const odd = extension("551d7f01", value, CRITICAL);
  refused(attest({ extra: [odd] }), `The signing certificate ${unknown}`);
  for (const anchor of ["root", "intermediate"] as const) {
    assert.deepEqual(signedStatement(attest(), pinning(anchor, {})), STATEMENT, anchor);
    const by = pinning(anchor, { extensions: [...CA, odd] });
    refused(attest(), `The pinned ${anchor} ${unknown}`, anchor, by);
  }
  for (const wrong of ["010101", "010100", "0102ffff", "0100", "0201ff"])
    for (const oid of ["551d7f01", "551d0f"]) {
      const extensions = [extension(oid, value, wrong)];
      refused(
        attest({ keyUsage: [], extra: extensions }),
        `The signing certificate ${flag}`,
        wrong,
      );
    }
  const shapes: [string, Buffer][] = [
    ["a fourth field", der(0x30, hex("0603551d7f"), hex("0101ff"), hex("0400"), hex("0400"))],
    ["no value", der(0x30, hex("0603551d7f"))],
    ["a value of another type", der(0x30, hex("0603551d7f"), hex("0500"))],
    ["an OID of another type", der(0x30, hex("0403551d7f"), hex("0400"))],
    ["another tag", der(0x31, hex("0603551d7f"), hex("0400"))],
  ];
  for (const [why, shape] of shapes) refused(attest({ extra: [shape] }), BAD_DER, why);
  assert.deepEqual(
    signedStatement(attest({ extra: [extension("551d7f01", value)] }), trust),
    STATEMENT,
  );
  const usage = [extension("551d25", hex("300a06082b06010505070303"), CRITICAL)];
  assert.deepEqual(signedStatement(attest({ usage }), trust), STATEMENT);
});

await test("the key usage of the leaf must hold digitalSignature", () => {
  const usage = "The key usage of the signing certificate is not digital signature";
  const cases: [string, Buffer[]][] = [
    ["absent", []],
    ["keyEncipherment only", [extension("551d0f", hex("03020520"), CRITICAL)]],
    ["keyCertSign only", [extension("551d0f", hex("03020204"), CRITICAL)]],
  ];
  for (const [why, keyUsage] of cases) refused(attest({ keyUsage }), usage, why);
  const none = [extension("551d0f", hex("030100"), CRITICAL)];
  refused(attest({ keyUsage: none }), WRONG_LEAF, "OpenSSL refuses a key usage without bits");
  const several = [extension("551d0f", hex("030205a0"), CRITICAL)];
  assert.deepEqual(signedStatement(attest({ keyUsage: several }), trust), STATEMENT);
});

await test("the certificates must use the algorithms of Fulcio", () => {
  const problem = "is not signed with ecdsa-with-SHA384";
  const sha1 = "06072a8648ce3d0401";
  const sha256 = "06082a8648ce3d040302";
  const cases = [
    { hash: "sha1", inner: sha1, outer: sha1 },
    { hash: "sha256", inner: sha256, outer: sha256 },
    { hash: "sha384", inner: sha256 },
    { hash: "sha384", outer: sha256 },
    { hash: "sha384", inner: "06082a8648ce3d0403030500", outer: "06082a8648ce3d0403030500" },
  ];
  for (const signed of cases) {
    const why = JSON.stringify(signed);
    refused(attest({ signed }), `The signing certificate ${problem}`, why);
    const by = pinning("intermediate", { signed });
    refused(attest(), `The pinned intermediate ${problem}`, why, by);
  }
  for (const curve of ["P-384", "secp256k1"])
    refused(attest({ key: keys(curve) }), "The key of the signing certificate is not P-256", curve);
});

await test("the integrated time must be inside the validity, both ends included", () => {
  const [from, to] = [LOGGED - 300, LOGGED + 300];
  for (const time of [from, to])
    assert.deepEqual(signedStatement(attest({}, { time }), trust), STATEMENT, String(time));
  for (const time of [from - 1, to + 1]) refused(attest({}, { time }), NOT_VALID, String(time));
  for (const validity of [{ from: "261228000501Z" }, { to: "261228000459Z" }]) {
    const expired = fakeSigstore(validity);
    refused(
      expired.attest(STATEMENT),
      "A pinned certificate was not valid when the log recorded the signature",
      JSON.stringify(validity),
      expired.trust,
    );
  }
});

await test("the bundle must hold exactly one entry of the pinned log", () => {
  const none = "The bundle has no transparency log entry";
  refused(
    changed(({ verificationMaterial }) => (verificationMaterial.tlogEntries = [])),
    none,
  );
  refused(
    changed(({ verificationMaterial }) =>
      Reflect.deleteProperty(verificationMaterial, "tlogEntries"),
    ),
    none,
  );
  refused(
    changed(({ verificationMaterial }, entry) => verificationMaterial.tlogEntries.push(entry)),
    "The bundle has more than one transparency log entry",
  );
  refused(
    changed((_, entry) => (entry.logId.keyId = digest(Buffer.from("log")).toString("base64"))),
    "The log entry is not from the pinned Rekor log",
  );
});

await test("the inclusion proof must lead from the entry to the signed root", () => {
  const sibling = digest(Buffer.from("sibling")).toString("base64");
  refused(
    changed((_, { inclusionProof }) => (inclusionProof.hashes[1] = sibling)),
    WRONG_PROOF,
    "bad sibling",
  );
  refused(
    changed((_, { inclusionProof }) => (inclusionProof.logIndex = "5")),
    WRONG_PROOF,
    "wrong index",
  );
  for (const index of ["7", "8"])
    refused(
      changed((_, { inclusionProof }) => (inclusionProof.logIndex = index)),
      "The inclusion proof index is outside the tree",
    );
  refused(
    changed((_, { inclusionProof }) => inclusionProof.hashes.pop()),
    "The inclusion proof is too short",
  );
  refused(
    changed((_, { inclusionProof }) => inclusionProof.hashes.push(sibling)),
    "The inclusion proof is too long",
  );
  refused(
    changed((_, { inclusionProof }) => (inclusionProof.hashes[0] = "AAAA")),
    "An inclusion proof hash is not 32 bytes",
  );
  for (const index of ["-1", "1.5", "04", "", "9007199254740993"])
    refused(
      changed((_, { inclusionProof }) => (inclusionProof.logIndex = index)),
      "The inclusion proof index is not a whole number",
      index,
    );
});

await test("the pinned key must sign a checkpoint of the tree of the proof", () => {
  refused(attest({}, { checkpointKey: keys("P-256") }), WRONG_CHECKPOINT, "another key");
  refused(attest({}, { signer: "rekor.example.test" }), WRONG_CHECKPOINT, "another signer");
  refused(attest({}, { origin: "x.test - 1" }), "The checkpoint is from another log");
  const [larger] = attest({}, { size: 8 }).verificationMaterial.tlogEntries;
  assert.ok(larger);
  refused(
    changed(
      (_, { inclusionProof }) => (inclusionProof.checkpoint = larger.inclusionProof.checkpoint),
    ),
    WRONG_TREE,
    "another tree",
  );
  refused(
    changed((_, { inclusionProof }) => (inclusionProof.treeSize = "8")),
    WRONG_TREE,
    "size",
  );
  refused(
    changed((_, { inclusionProof }) => (inclusionProof.rootHash = larger.inclusionProof.rootHash)),
    WRONG_TREE,
    "root",
  );
  const note = (edit: (text: string) => string) =>
    changed((_, { inclusionProof: { checkpoint } }) => {
      checkpoint.envelope = edit(checkpoint.envelope);
    });
  refused(
    note((text) => text.replace("\n7\n", "\n8\n")),
    WRONG_CHECKPOINT,
    "edited size",
  );
  refused(
    note((text) => text.replace(KEY_HINT, "$1AAAA")),
    WRONG_CHECKPOINT,
    "another key hint",
  );
  refused(
    note((text) => text.split("\n\n")[0] ?? ""),
    WRONG_CHECKPOINT,
    "no signature",
  );
  refused(
    changed((_, entry) => Reflect.deleteProperty(entry.inclusionProof, "checkpoint")),
    WRONG_CHECKPOINT,
    "no checkpoint",
  );
  refused(
    note((text) => `${text.trimEnd()}=\n`),
    "The checkpoint signature is not base64",
  );
  // Other witnesses may sign the note too.
  const witnessed = note((text) => text.replace("\n\n", "\n\n— witness.test AAAAAAAA\n"));
  assert.deepEqual(signedStatement(witnessed, trust), STATEMENT);
});

await test("the logged body must be this envelope, signature and certificate", () => {
  const entry = "The log entry is for another";
  const kind = "The log entry is not a dsse 0.0.1 entry";
  const wrong = "0".repeat(64);
  const cases: [string, NonNullable<Logged["body"]>][] = [
    [kind, (body) => (body.kind = "intoto")],
    [kind, (body) => (body.apiVersion = "0.0.2")],
    [`${entry} payload`, ({ spec }) => (spec.payloadHash.value = wrong)],
    [`${entry} payload`, ({ spec }) => (spec.payloadHash.algorithm = "sha512")],
    [`${entry} envelope`, ({ spec }) => (spec.envelopeHash.value = wrong)],
    [`${entry} signature`, ({ spec }) => (spec.signatures = [])],
    [`${entry} signature`, ({ spec }) => spec.signatures.push({ signature: "", verifier: "" })],
    [`${entry} signature`, ({ spec }) => (spec.signatures[0] = { signature: "", verifier: "" })],
    [
      `${entry} certificate`,
      ({ spec }) => (spec.signatures = spec.signatures.map((one) => ({ ...one, verifier: "" }))),
    ],
  ];
  for (const [message, body] of cases) refused(attest({}, { body }), message);
  // The whole entry of another envelope is a good entry, but not for this one.
  const [foreign] = fake.attest({ ok: false }).verificationMaterial.tlogEntries;
  assert.ok(foreign);
  refused(
    changed(({ verificationMaterial }) => (verificationMaterial.tlogEntries = [foreign])),
    `${entry} payload`,
  );
});

await test("the signed entry timestamp covers the time, the index and the body", () => {
  refused(attest({}, { promiseKey: keys("P-256") }), WRONG_PROMISE, "another key");
  refused(
    changed((_, entry) => (entry.integratedTime = String(LOGGED + 1))),
    WRONG_PROMISE,
    "time",
  );
  refused(
    changed((_, entry) => (entry.logIndex = "1")),
    WRONG_PROMISE,
    "index",
  );
  const [later] = attest({}, { time: LOGGED + 1 }).verificationMaterial.tlogEntries;
  assert.ok(later);
  refused(
    changed((_, entry) => (entry.inclusionPromise = later.inclusionPromise)),
    WRONG_PROMISE,
    "the promise of another entry",
  );
  refused(
    changed((_, entry) => Reflect.deleteProperty(entry, "inclusionPromise")),
    "The signed entry timestamp is not base64",
  );
});

await test("the envelope must have one signature by the certificate", () => {
  refused(
    changed(({ dsseEnvelope }) => (dsseEnvelope.payloadType = "text/plain")),
    "The envelope has another payload type",
  );
  refused(
    changed(({ dsseEnvelope }) => (dsseEnvelope.payload = Buffer.from("{}").toString("base64"))),
    "The signing certificate did not sign the envelope",
  );
  const count = "The envelope does not have exactly one signature";
  refused(
    changed(({ dsseEnvelope }) => (dsseEnvelope.signatures = [])),
    count,
  );
  refused(
    changed(({ dsseEnvelope }) => dsseEnvelope.signatures.push({ sig: "AAAA" })),
    count,
  );
  refused(
    changed(({ dsseEnvelope }) => (dsseEnvelope.payload += "\n")),
    "The envelope payload is not base64",
  );
});

await test("unknown fields change no verdict", () => {
  const extend = (bundle: Bundle) => {
    const [entry] = bundle.verificationMaterial.tlogEntries;
    for (const part of [
      bundle,
      bundle.verificationMaterial,
      bundle.dsseEnvelope,
      entry,
      entry?.inclusionProof,
    ])
      Object.assign(part ?? {}, { trusted: true, x509CertificateChain: {}, timestamps: [] });
    return bundle;
  };
  assert.deepEqual(signedStatement(extend(attest()), trust), STATEMENT);
  refused(extend(attest({ by: keys("P-384") })), WRONG_LEAF);
  refused(extend(attest({}, { time: LOGGED + 301 })), NOT_VALID);
  refused(extend(attest({}, { checkpointKey: keys("P-256") })), WRONG_CHECKPOINT);
});

await test("a certificate that is not strict DER is refused", () => {
  const good = fake.leaf();
  const withRaw = (raw: Buffer) => fake.attest(STATEMENT, {}, {}, raw);
  const body = good.subarray(4);
  assert.equal(good[1], 0x82);
  const cases: [string, Buffer][] = [
    ["trailing byte", Buffer.concat([good, Buffer.of(0)])],
    ["trailing value", Buffer.concat([good, hex("0500")])],
    ["length in three octets", Buffer.concat([hex("308300"), good.subarray(2, 4), body])],
    ["indefinite length", Buffer.concat([hex("3080"), body, hex("0000")])],
    ["truncated", good.subarray(0, -1)],
    ["one byte", Buffer.of(0x30)],
    ["another tag", Buffer.concat([Buffer.of(0x31), good.subarray(1)])],
    ["PEM", Buffer.from(new X509Certificate(good).toString())],
  ];
  for (const [why, raw] of cases) refused(withRaw(raw), BAD_DER, why);
  refused(withRaw(hex("3000")), "The signing certificate has no extensions");
  refused(
    attest({ extra: [fulcio(8, "https://x.test")] }),
    "The signing certificate repeats an extension",
  );
  refused(attest({ extra: [CODE_SIGNING] }), "The signing certificate repeats an extension");
  // The intermediate signed the lengths inside unrelated extensions, so they are not read.
  const odd = der(0x30, hex("06022a03"), der(0x04, hex("0c810141")));
  assert.deepEqual(signedStatement(attest({ extra: [odd] }), trust), STATEMENT);
});

await test("anything that is not a bundle is refused", () => {
  const absent = "The signing certificate is not base64";
  for (const bundle of [undefined, null, 1, "x", [], {}])
    refused(bundle, absent, JSON.stringify(bundle));
  refused(
    changed((_, entry) => (entry.canonicalizedBody = Buffer.from("{").toString("base64"))),
    MALFORMED,
  );
  refused(
    changed((_, { inclusionProof }) => (inclusionProof.rootHash = "?")),
    "The inclusion proof root hash is not base64",
  );
});
