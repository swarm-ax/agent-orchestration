import { createHash, generateKeyPairSync, sign, type KeyObject } from "node:crypto";

import { TRUST, type Trust } from "./sigstore-anchors.ts";

/** A throwaway Sigstore: a root, an intermediate and a log, in the formats of the public one. */

type Key = { publicKey: KeyObject; privateKey: KeyObject };

export const hex = (text: string): Buffer => Buffer.from(text, "hex");
export const keys = (namedCurve: string): Key => generateKeyPairSync("ec", { namedCurve });
export const digest = (...parts: Uint8Array[]): Buffer =>
  createHash("sha256").update(Buffer.concat(parts)).digest();

export function der(tag: number, ...parts: Uint8Array[]): Buffer {
  const body = Buffer.concat(parts);
  const { length } = body;
  const size =
    length < 128 ? [length] : length < 256 ? [0x81, length] : [0x82, length >> 8, length & 255];
  return Buffer.concat([Buffer.from([tag, ...size]), body]);
}

const ECDSA_SHA384 = "06082a8648ce3d040303";
export const extension = (oid: string, value: Buffer, flag = ""): Buffer =>
  der(0x30, der(0x06, hex(oid)), hex(flag), der(0x04, value));
export const CRITICAL = "0101ff";
export const KEY_USAGE: Buffer = extension("551d0f", hex("03020780"), CRITICAL);
export const CA: readonly Buffer[] = [
  der(0x30, hex("0603551d13"), hex("0101ff"), der(0x04, hex("30030101ff"))),
  der(0x30, hex("0603551d0f"), hex("0101ff"), der(0x04, hex("03020106"))),
];
const name = (text: string) =>
  der(0x30, der(0x31, der(0x30, hex("0603550403"), der(0x0c, Buffer.from(text)))));
export const fulcioOid = (field: number): Buffer =>
  hex(`060a2b0601040183bf3001${field.toString(16).padStart(2, "0")}`);
export const fulcio = (field: number, text: string): Buffer =>
  der(0x30, fulcioOid(field), der(0x04, der(0x0c, Buffer.from(text))));
export const CODE_SIGNING = der(
  0x30,
  hex("0603551d25"),
  der(0x04, der(0x30, hex("06082b06010505070303"))),
);

type Issued = {
  subject: string;
  key: Key;
  issuer: string;
  by: Key;
  extensions: readonly Buffer[];
  from?: string;
  to?: string;
  signed?: Signed;
};
/** The hash of the signature and the DER of the inner and outer algorithm. */
type Signed = { hash: string; inner?: string; outer?: string };

export function certificate(issued: Issued): Buffer {
  const {
    subject,
    key,
    issuer,
    by,
    extensions,
    from = "220101000000Z",
    to = "311005000000Z",
    signed: { hash, inner = ECDSA_SHA384, outer = ECDSA_SHA384 } = { hash: "sha384" },
  } = issued;
  const time = (text: string) => der(0x17, Buffer.from(text));
  const body = der(
    0x30,
    hex("a003020102020101"),
    der(0x30, hex(inner)),
    name(issuer),
    der(0x30, time(from), time(to)),
    name(subject),
    key.publicKey.export({ type: "spki", format: "der" }),
    der(0xa3, der(0x30, ...extensions)),
  );
  const signature = der(0x03, Buffer.from([0]), sign(hash, body, by.privateKey));
  return der(0x30, body, der(0x30, hex(outer)), signature);
}

/** The hash of a Merkle tree and the audit path of a leaf, by the recursive RFC 6962 definition. */
export function merkle(leaves: readonly Buffer[], index: number): { root: Buffer; path: Buffer[] } {
  const [only] = leaves;
  if (only !== undefined && leaves.length === 1) return { root: only, path: [] };
  let split = 1;
  while (split * 2 < leaves.length) split *= 2;
  const left = merkle(leaves.slice(0, split), index);
  const right = merkle(leaves.slice(split), index - split);
  return {
    root: digest(Buffer.of(1), left.root, right.root),
    path: index < split ? [...left.path, right.root] : [...right.path, left.root],
  };
}

/** 2026-12-28T00:05:00Z, in the middle of the validity of a leaf. */
export const LOGGED = Date.UTC(2026, 11, 28, 0, 5) / 1000;

export type Certified = {
  san?: string;
  started?: string;
  oidc?: string;
  /** Another key signs the leaf in the name of the intermediate. */
  by?: Key;
  /** Replaces the DER of extension 18, to forge its length octets. */
  startedDer?: Buffer;
  /** Replaces the extended key usage. */
  usage?: readonly Buffer[];
  /** Replaces the key usage. */
  keyUsage?: readonly Buffer[];
  /** Replaces the P-256 key of the leaf. */
  key?: Key;
  signed?: Signed;
  extra?: readonly Buffer[];
};
export type Logged = {
  time?: number;
  size?: number;
  index?: number;
  /** The key that signs the checkpoint, the signed entry timestamp or both. */
  checkpointKey?: Key;
  promiseKey?: Key;
  origin?: string;
  signer?: string;
  /** Changes the logged body before the log hashes and signs it. */
  body?: (body: LogBody) => void;
};
type Hashed = { algorithm: string; value: string };
type LogBody = {
  apiVersion: string;
  kind: string;
  spec: {
    envelopeHash: Hashed;
    payloadHash: Hashed;
    signatures: { signature: string; verifier: string }[];
  };
};

type Envelope = { payload: string; payloadType: string; signatures: { sig: string }[] };
type LogEntry = {
  logIndex: string;
  logId: { keyId: string };
  kindVersion: { kind: string; version: string };
  integratedTime: string;
  inclusionPromise: { signedEntryTimestamp: string };
  inclusionProof: {
    logIndex: string;
    rootHash: string;
    treeSize: string;
    hashes: string[];
    checkpoint: { envelope: string };
  };
  canonicalizedBody: string;
};
export type Bundle = {
  mediaType: string;
  verificationMaterial: { certificate: { rawBytes: string }; tlogEntries: LogEntry[] };
  dsseEnvelope: Envelope;
};
type FakeSigstore = {
  trust: Trust;
  leaf: (certified?: Certified) => Buffer;
  /** A signed and logged bundle. `raw` replaces the certificate bytes. */
  attest: (statement: object, certified?: Certified, logged?: Logged, raw?: Buffer) => Bundle;
  keys: { root: Key; intermediate: Key };
};

const PAYLOAD_TYPE = "application/vnd.in-toto+json";

/** `caValidity` replaces the UTCTime bounds of the intermediate. */
export function fakeSigstore(caValidity: { from?: string; to?: string } = {}): FakeSigstore {
  const [rootKey, issuerKey, logKey, leafKey] = [
    keys("P-384"),
    keys("P-384"),
    keys("P-256"),
    keys("P-256"),
  ];
  const root = certificate({
    subject: "root",
    key: rootKey,
    issuer: "root",
    by: rootKey,
    extensions: CA,
  });
  const intermediate = certificate({
    subject: "intermediate",
    key: issuerKey,
    issuer: "root",
    by: rootKey,
    extensions: CA,
    ...caValidity,
  });
  const spki = logKey.publicKey.export({ type: "spki", format: "der" });
  const trust: Trust = {
    signer: TRUST.signer,
    root: root.toString("base64"),
    intermediate: intermediate.toString("base64"),
    logKey: spki.toString("base64"),
  };

  function leaf(certified: Certified = {}): Buffer {
    const { san = TRUST.signer, started = TRUST.signer, startedDer, by = issuerKey } = certified;
    const { oidc = "https://token.actions.githubusercontent.com" } = certified;
    const alternative = der(0x30, der(0x86, Buffer.from(san)));
    return certificate({
      subject: "leaf",
      key: certified.key ?? leafKey,
      issuer: "intermediate",
      by,
      from: "261228000000Z",
      to: "261228001000Z",
      ...(certified.signed && { signed: certified.signed }),
      extensions: [
        ...(certified.keyUsage ?? [KEY_USAGE]),
        ...(certified.usage ?? [CODE_SIGNING]),
        der(0x30, hex("0603551d11"), hex("0101ff"), der(0x04, alternative)),
        fulcio(8, oidc),
        startedDer === undefined ? fulcio(18, started) : der(0x30, fulcioOid(18), startedDer),
        ...(certified.extra ?? []),
      ],
    });
  }

  function log(raw: string, envelope: Envelope, logged: Logged): LogEntry {
    const { time = LOGGED, size = 7, index = 4, origin = "rekor.sigstore.dev - 1" } = logged;
    const { signer = "rekor.sigstore.dev", checkpointKey = logKey, promiseKey = logKey } = logged;
    const hashed = (bytes: Buffer): Hashed => ({
      algorithm: "sha256",
      value: digest(bytes).toString("hex"),
    });
    const lines = Array.from({ length: Math.ceil(raw.length / 64) }, (_, row) =>
      raw.slice(row * 64, row * 64 + 64),
    );
    const pem = ["-----BEGIN CERTIFICATE-----", ...lines, "-----END CERTIFICATE-----", ""];
    const content: LogBody = {
      apiVersion: "0.0.1",
      kind: "dsse",
      spec: {
        envelopeHash: hashed(Buffer.from(JSON.stringify(envelope))),
        payloadHash: hashed(Buffer.from(envelope.payload, "base64")),
        signatures: envelope.signatures.map(({ sig }) => ({
          signature: sig,
          verifier: Buffer.from(pem.join("\n")).toString("base64"),
        })),
      },
    };
    logged.body?.(content);
    const body = Buffer.from(JSON.stringify(content));
    const leaves = Array.from({ length: size }, (_, at) =>
      digest(Buffer.of(0), at === index ? body : Buffer.from(`entry ${at}`)),
    );
    const { root: tree, path } = merkle(leaves, index);
    const rootHash = tree.toString("base64");
    const note = `${origin}\n${size}\n${rootHash}\n`;
    const signature = Buffer.concat([
      digest(spki).subarray(0, 4),
      sign("sha256", Buffer.from(note), checkpointKey.privateKey),
    ]);
    const canonicalizedBody = body.toString("base64");
    const promise = JSON.stringify({
      body: canonicalizedBody,
      integratedTime: time,
      logID: digest(spki).toString("hex"),
      logIndex: 1000 + index,
    });
    return {
      logIndex: String(1000 + index),
      logId: { keyId: digest(spki).toString("base64") },
      kindVersion: { kind: "dsse", version: "0.0.1" },
      integratedTime: String(time),
      inclusionPromise: {
        signedEntryTimestamp: sign("sha256", Buffer.from(promise), promiseKey.privateKey).toString(
          "base64",
        ),
      },
      inclusionProof: {
        logIndex: String(index),
        rootHash,
        treeSize: String(size),
        hashes: path.map((hash) => hash.toString("base64")),
        checkpoint: { envelope: `${note}\n— ${signer} ${signature.toString("base64")}\n` },
      },
      canonicalizedBody,
    };
  }

  function attest(
    statement: object,
    certified: Certified = {},
    logged: Logged = {},
    raw: Buffer = leaf(certified),
  ): Bundle {
    const payload = Buffer.from(JSON.stringify(statement));
    const header = Buffer.from(`DSSEv1 ${PAYLOAD_TYPE.length} ${PAYLOAD_TYPE} ${payload.length} `);
    const signature = sign(
      "sha256",
      Buffer.concat([header, payload]),
      (certified.key ?? leafKey).privateKey,
    );
    const dsseEnvelope: Envelope = {
      payload: payload.toString("base64"),
      payloadType: PAYLOAD_TYPE,
      signatures: [{ sig: signature.toString("base64") }],
    };
    const rawBytes = raw.toString("base64");
    return {
      mediaType: "application/vnd.dev.sigstore.bundle.v0.3+json",
      verificationMaterial: {
        certificate: { rawBytes },
        tlogEntries: [log(rawBytes, dsseEnvelope, logged)],
      },
      dsseEnvelope,
    };
  }
  return { trust, leaf, attest, keys: { root: rootKey, intermediate: issuerKey } };
}
