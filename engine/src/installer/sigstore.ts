import { createHash, createPublicKey, verify, X509Certificate, type KeyObject } from "node:crypto";

import { InstallError } from "./fields.ts";
import type { Trust } from "./sigstore-anchors.ts";

const PAYLOAD_TYPE = "application/vnd.in-toto+json";
const LOG_NAME = "rekor.sigstore.dev";
const OIDC_ISSUER = "https://token.actions.githubusercontent.com";
const CODE_SIGNING = "1.3.6.1.5.5.7.3.3";
/** `1.3.6.1.4.1.57264.1`, the parent of the Fulcio extensions, in DER. */
const FULCIO = "2b0601040183bf3001";
/** `ecdsa-with-SHA384` without parameters, in DER. */
const ECDSA_SHA384 = "06082a8648ce3d040303";
const KEY_USAGE = "551d0f";
const BASIC_CONSTRAINTS = "551d13";
/** Critical extensions checked here or by OpenSSL: key usage, alternative name, CA and extended usage. */
const UNDERSTOOD = new Set([KEY_USAGE, "551d11", BASIC_CONSTRAINTS, "551d25"]);
const BAD_DER = "A certificate is not strict DER";

export function at(value: unknown, ...path: (string | number)[]): unknown {
  let found = value;
  for (const key of path) {
    if (typeof found !== "object" || found === null || !Object.hasOwn(found, key)) return undefined;
    found = (found as Record<string | number, unknown>)[key];
  }
  return found;
}

export const list = (value: unknown): readonly unknown[] => (Array.isArray(value) ? value : []);

function need(ok: boolean, problem: string): asserts ok {
  if (!ok) throw new InstallError("provenance", problem);
}

const sha256 = (...parts: Uint8Array[]): Buffer =>
  createHash("sha256").update(Buffer.concat(parts)).digest();

function base64(value: unknown, name: string): Buffer {
  const bytes = Buffer.from(typeof value === "string" ? value : "", "base64");
  need(bytes.length > 0 && bytes.toString("base64") === value, `${name} is not base64`);
  return bytes;
}

/** A protobuf JSON `int64`: a decimal string. */
function integer(value: unknown, name: string): number {
  const number = Number(value);
  need(
    Number.isSafeInteger(number) && number >= 0 && String(number) === value,
    `${name} is not a whole number`,
  );
  return number;
}

type Der = { tag: number; body: Buffer };

/** The DER values that fill `bytes`. Lengths must be definite, minimal and inside `bytes`. */
function derValues(bytes: Buffer): Der[] {
  const values: Der[] = [];
  let next = 0;
  while (next < bytes.length) {
    need(next + 2 <= bytes.length, BAD_DER);
    const tag = bytes.readUInt8(next);
    let size = bytes.readUInt8(next + 1);
    let start = next + 2;
    if (size >= 0x80) {
      const octets = size - 0x80;
      need(octets >= 1 && octets <= 3 && start + octets <= bytes.length, BAD_DER);
      size = bytes.readUIntBE(start, octets);
      start += octets;
      need(size >= Math.max(0x80, 256 ** (octets - 1)), BAD_DER);
    }
    next = start + size;
    need(next <= bytes.length, BAD_DER);
    values.push({ tag, body: bytes.subarray(start, next) });
  }
  return values;
}

function onlyValue(bytes: Buffer, tag: number): Buffer {
  const [value, ...rest] = derValues(bytes);
  need(value?.tag === tag && rest.length === 0, BAD_DER);
  return value.body;
}

/**
 * The extension values of a certificate by the hex of their OID. The certificate must be signed with
 * the pinned algorithm, and must not mark an extension critical that nothing here understands.
 */
function extensionsOf(certificate: Buffer, name: string): ReadonlyMap<string, Buffer> {
  const [tbs, algorithm] = derValues(onlyValue(certificate, 0x30));
  const parts = derValues(tbs?.body ?? Buffer.alloc(0));
  const wrapper = parts.find(({ tag }) => tag === 0xa3);
  need(wrapper !== undefined, `${name} has no extensions`);
  // The version and the serial number come before the inner copy of the algorithm.
  const named = [algorithm, parts[2]].map((part) => part?.body.toString("hex"));
  need(
    named.every((algorithmId) => algorithmId === ECDSA_SHA384),
    `${name} is not signed with ecdsa-with-SHA384`,
  );
  const found = new Map<string, Buffer>();
  for (const { tag, body } of derValues(onlyValue(wrapper.body, 0x30))) {
    const fields = derValues(body);
    const [id, value] = [fields[0], fields.at(-1)];
    need(tag === 0x30 && id?.tag === 0x06 && value?.tag === 0x04 && fields.length <= 3, BAD_DER);
    const oid = id.body.toString("hex");
    need(!found.has(oid), `${name} repeats an extension`);
    found.set(oid, value.body);
    if (fields.length < 3) continue;
    // DER omits the default FALSE and writes TRUE as ff.
    const [, critical] = fields;
    need(
      critical?.tag === 0x01 && critical.body.toString("hex") === "ff",
      `${name} has an invalid critical flag`,
    );
    need(UNDERSTOOD.has(oid), `${name} has an unknown critical extension`);
  }
  return found;
}

/** The certificates from the leaf up to the pinned root, once each is signed by the next. */
function certificateChain(raw: Buffer, trust: Trust): [X509Certificate, ...X509Certificate[]] {
  const pinned = (text: string, name: string) => {
    const bytes = Buffer.from(text, "base64");
    extensionsOf(bytes, name);
    return new X509Certificate(bytes);
  };
  const root = pinned(trust.root, "The pinned root");
  const intermediate = pinned(trust.intermediate, "The pinned intermediate");
  const leaf = new X509Certificate(raw);
  const issued = (child: X509Certificate, by: X509Certificate) =>
    by.ca && child.checkIssued(by) && child.verify(by.publicKey);
  need(issued(intermediate, root), "The Fulcio intermediate is not signed by the pinned root");
  need(
    issued(leaf, intermediate),
    "The signing certificate is not signed by the pinned Fulcio intermediate",
  );
  return [leaf, intermediate, root];
}

function checkSigner(
  leaf: X509Certificate,
  extensions: ReadonlyMap<string, Buffer>,
  signer: string,
): void {
  const field = (number: number): string => {
    const value = extensions.get(FULCIO + number.toString(16).padStart(2, "0"));
    return value === undefined ? "" : onlyValue(value, 0x0c).toString("utf8");
  };
  // Fulcio gives a leaf no basic constraints. `leaf.ca` is false for a CA without keyCertSign.
  need(
    !extensions.has(BASIC_CONSTRAINTS) && list(leaf.keyUsage).includes(CODE_SIGNING),
    "The signing certificate is not for code signing",
  );
  // A BIT STRING: the count of unused bits, then the bits. The first one is digitalSignature.
  const usage = extensions.get(KEY_USAGE);
  const bits = usage === undefined ? undefined : onlyValue(usage, 0x03);
  need(
    bits !== undefined && bits.length >= 2 && ((bits[1] ?? 0) & 0x80) !== 0,
    "The key usage of the signing certificate is not digital signature",
  );
  need(
    leaf.publicKey.asymmetricKeyDetails?.namedCurve === "prime256v1",
    "The key of the signing certificate is not P-256",
  );
  need(leaf.subjectAltName === `URI:${signer}`, "The certificate names another workflow");
  // Field 8 is the token issuer. Field 18 is the workflow that started the run: a workflow that
  // calls the publisher as a reusable one gets the name of the publisher only in the SAN.
  need(field(8) === OIDC_ISSUER, "The certificate names another token issuer");
  need(field(18) === signer, "Another workflow started the signing run");
}

type Envelope = { payload: Buffer; payloadText: string; signature: string };

function checkEnvelope(envelope: unknown, key: KeyObject): Envelope {
  need(at(envelope, "payloadType") === PAYLOAD_TYPE, "The envelope has another payload type");
  const payload = base64(at(envelope, "payload"), "The envelope payload");
  need(
    list(at(envelope, "signatures")).length === 1,
    "The envelope does not have exactly one signature",
  );
  const signature = base64(at(envelope, "signatures", 0, "sig"), "The envelope signature");
  const header = `DSSEv1 ${PAYLOAD_TYPE.length} ${PAYLOAD_TYPE} ${payload.length} `;
  need(
    verify("sha256", Buffer.concat([Buffer.from(header), payload]), key, signature),
    "The signing certificate did not sign the envelope",
  );
  return {
    payload,
    payloadText: payload.toString("base64"),
    signature: signature.toString("base64"),
  };
}

/** Whether a Rekor `dsse` 0.0.1 entry records this envelope, signature and certificate. */
function checkBody(body: unknown, envelope: Envelope, leaf: X509Certificate): void {
  const { payload, payloadText, signature } = envelope;
  need(
    at(body, "kind") === "dsse" && at(body, "apiVersion") === "0.0.1",
    "The log entry is not a dsse 0.0.1 entry",
  );
  const holds = (field: string, bytes: Buffer): boolean =>
    at(body, "spec", field, "algorithm") === "sha256" &&
    at(body, "spec", field, "value") === sha256(bytes).toString("hex");
  need(holds("payloadHash", payload), "The log entry is for another payload");
  // Rekor hashes the envelope as the client sent it. This is how the attest action serializes it.
  const sent = {
    payload: payloadText,
    payloadType: PAYLOAD_TYPE,
    signatures: [{ sig: signature }],
  };
  need(
    holds("envelopeHash", Buffer.from(JSON.stringify(sent))),
    "The log entry is for another envelope",
  );
  need(
    list(at(body, "spec", "signatures")).length === 1 &&
      at(body, "spec", "signatures", 0, "signature") === signature,
    "The log entry is for another signature",
  );
  need(
    at(body, "spec", "signatures", 0, "verifier") ===
      Buffer.from(leaf.toString()).toString("base64"),
    "The log entry is for another certificate",
  );
}

/** The root of a Merkle tree from one leaf and its audit path (RFC 9162, section 2.1.3.2). */
function merkleRoot(leaf: Buffer, index: number, size: number, path: readonly Buffer[]): Buffer {
  need(index < size, "The inclusion proof index is outside the tree");
  const node = (left: Buffer, right: Buffer) => sha256(Buffer.of(1), left, right);
  let [hash, position, last] = [leaf, index, size - 1];
  for (const sibling of path) {
    need(last > 0, "The inclusion proof is too long");
    need(sibling.length === 32, "An inclusion proof hash is not 32 bytes");
    if (position % 2 === 1 || position === last) {
      hash = node(sibling, hash);
      // The last node of a level without a sibling moves up unchanged.
      while (position % 2 === 0 && position > 0) [position, last] = [position / 2, last / 2];
    } else hash = node(hash, sibling);
    [position, last] = [Math.floor(position / 2), Math.floor(last / 2)];
  }
  need(last === 0, "The inclusion proof is too short");
  return hash;
}

/** The `<size>\n<root hash>` that the log signed: a signed note of the pinned key. */
function checkpointTree(note: unknown, key: KeyObject, logId: Buffer): string {
  const [text = "", signatures = ""] = typeof note === "string" ? note.split("\n\n") : [];
  const prefix = `— ${LOG_NAME} `;
  const signed = signatures.split("\n").some((line) => {
    if (!line.startsWith(prefix)) return false;
    const signature = base64(line.slice(prefix.length), "The checkpoint signature");
    return (
      signature.subarray(0, 4).equals(logId.subarray(0, 4)) &&
      verify("sha256", Buffer.from(`${text}\n`), key, signature.subarray(4))
    );
  });
  need(signed, "The checkpoint is not signed by the pinned Rekor key");
  const [origin = "", ...tree] = text.split("\n");
  need(origin.startsWith(`${LOG_NAME} - `), "The checkpoint is from another log");
  return tree.slice(0, 2).join("\n");
}

/** The time at which the pinned Rekor log took `entry`, once its body, proof and promise hold. */
function loggedAt(entry: unknown, envelope: Envelope, leaf: X509Certificate, trust: Trust): number {
  const spki = Buffer.from(trust.logKey, "base64");
  const key = createPublicKey({ key: spki, format: "der", type: "spki" });
  const logId = sha256(spki);
  need(
    at(entry, "logId", "keyId") === logId.toString("base64"),
    "The log entry is not from the pinned Rekor log",
  );
  const body = base64(at(entry, "canonicalizedBody"), "The log entry body");
  checkBody(JSON.parse(body.toString("utf8")), envelope, leaf);

  const proof = at(entry, "inclusionProof");
  const size = integer(at(proof, "treeSize"), "The inclusion proof tree size");
  const rootHash = base64(at(proof, "rootHash"), "The inclusion proof root hash");
  need(
    checkpointTree(at(proof, "checkpoint", "envelope"), key, logId) ===
      `${size}\n${rootHash.toString("base64")}`,
    "The checkpoint is for another tree than the inclusion proof",
  );
  const index = integer(at(proof, "logIndex"), "The inclusion proof index");
  const path = list(at(proof, "hashes")).map((hash) => base64(hash, "An inclusion proof hash"));
  need(
    merkleRoot(sha256(Buffer.of(0), body), index, size, path).equals(rootHash),
    "The inclusion proof does not lead to the signed root",
  );

  const integratedTime = integer(at(entry, "integratedTime"), "The integrated time");
  const promise = JSON.stringify({
    body: body.toString("base64"),
    integratedTime,
    logID: logId.toString("hex"),
    logIndex: integer(at(entry, "logIndex"), "The log index"),
  });
  const promised = at(entry, "inclusionPromise", "signedEntryTimestamp");
  need(
    verify("sha256", Buffer.from(promise), key, base64(promised, "The signed entry timestamp")),
    "The signed entry timestamp is not from the pinned Rekor key",
  );
  return integratedTime * 1000;
}

/**
 * The in-toto payload of a Sigstore bundle. Throws `provenance`, with one text per check, unless the
 * trusted workflow signed it with a certificate that was valid when the pinned log recorded it.
 * It reads no network, clock, file or variable. README.md lists what it does not check.
 */
export function verifyBundle(bundle: unknown, trust: Trust): Buffer {
  const material = at(bundle, "verificationMaterial");
  const raw = base64(at(material, "certificate", "rawBytes"), "The signing certificate");
  const extensions = extensionsOf(raw, "The signing certificate");
  const [leaf, ...issuers] = certificateChain(raw, trust);
  checkSigner(leaf, extensions, trust.signer);
  const envelope = checkEnvelope(at(bundle, "dsseEnvelope"), leaf.publicKey);
  const entries = list(at(material, "tlogEntries"));
  need(entries.length > 0, "The bundle has no transparency log entry");
  need(entries.length === 1, "The bundle has more than one transparency log entry");
  const time = loggedAt(entries[0], envelope, leaf, trust);
  // Both ends of a validity are inclusive (RFC 5280, section 4.1.2.5).
  const valid = ({ validFrom, validTo }: X509Certificate) => {
    const from = Date.parse(validFrom);
    const to = Date.parse(validTo);
    return Number.isFinite(from) && Number.isFinite(to) && from <= time && time <= to;
  };
  need(valid(leaf), "The signing certificate was not valid when the log recorded the signature");
  need(
    issuers.every(valid),
    "A pinned certificate was not valid when the log recorded the signature",
  );
  return envelope.payload;
}
