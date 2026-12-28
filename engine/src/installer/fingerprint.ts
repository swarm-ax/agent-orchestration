import { createHash, createPublicKey, verify, X509Certificate } from "node:crypto";
import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import process from "node:process";

import { pythonRegex } from "../parity/regex.ts";
import { messageOf } from "./files.ts";
import { InstallError, isVersion, parseContentManifest } from "./manifest.ts";

const REPOSITORY = "swarm-ax/agent-orchestration";
const DOWNLOADS = `https://github.com/${REPOSITORY}/releases/download`;
const ATTESTATIONS = `https://api.github.com/repos/${REPOSITORY}/attestations`;
/** The publisher attests the `manifest.json` of the content release as the predicate of this type. */
export const PREDICATE_TYPE = `https://github.com/${REPOSITORY}/engine-identity/v1`;
const STATEMENT_TYPE = "https://in-toto.io/Statement/v1";
const PAYLOAD_TYPE = "application/vnd.in-toto+json";
const MARKER = pythonRegex("\\A[0-9a-f]{12,64}\\Z");
const VERSION_LINE = pythonRegex('\\A  version: *"([0-9.]+)" *\\Z');

/** Who may sign: the issuer of the signing certificate and the workflow it must name. */
export type Trust = { issuerKey: string; signer: string };
export const TRUST: Trust = {
  signer: `https://github.com/${REPOSITORY}/.github/workflows/engine-publish.yml@refs/heads/main`,
  /** `sigstore-intermediate` of the Sigstore public-good instance, valid until 2031-10-05. */
  issuerKey: `-----BEGIN PUBLIC KEY-----
MHYwEAYHKoZIzj0CAQYFK4EEACIDYgAE8RVS/ysH+NOvuDZyPIZtilgUF9NlarYp
Ad9HP1vBBH1U5CV77LSS7s0ZiH4nE7Hv7ptS6LvvR/STk798LVgMzLlJ4HeIfF3t
HSaexLcYpSASr1kS0N/RgBJz/9jWCiXn
-----END PUBLIC KEY-----
`,
};
const OIDC_ISSUER = "https://token.actions.githubusercontent.com";

type Fetch = (url: string, init: RequestInit) => Promise<Response>;
export type ResolveOptions = { fetch?: Fetch; trust?: Trust };

function at(value: unknown, ...path: (string | number)[]): unknown {
  let found = value;
  for (const key of path) {
    if (typeof found !== "object" || found === null || !Object.hasOwn(found, key)) return undefined;
    found = (found as Record<string | number, unknown>)[key];
  }
  return found;
}

const list = (value: unknown): readonly unknown[] => (Array.isArray(value) ? value : []);

function skillVersion(skill: string): string {
  const [first, ...lines] = readFileSync(join(skill, "SKILL.md"), "utf8").split("\n");
  const end = first === "---" ? lines.indexOf("---") : 0;
  for (const line of lines.slice(0, Math.max(end, 0))) {
    const version = VERSION_LINE.exec(line)?.[1];
    if (isVersion(version)) return version;
  }
  throw new InstallError("error", `Cannot read the version of ${skill}/SKILL.md`);
}

/**
 * The engine identity of a skill folder: SHA-256 of its version and its sorted `engine-changes/`
 * marker names, one per line. `skill_identity` in `orch-launcher.sh` computes the same.
 */
export function skillFingerprint(skill: string): { version: string; fingerprint: string } {
  const version = skillVersion(skill);
  const dir = join(skill, "engine-changes");
  const names =
    lstatSync(dir, { throwIfNoEntry: false })?.isDirectory() === true ? readdirSync(dir) : [];
  const markers = names.filter((name) => {
    const found = MARKER.test(name) ? lstatSync(join(dir, name)) : undefined;
    return found?.isFile() === true && found.size === 0;
  });
  const text = [version, ...markers.sort(), ""].join("\n");
  return { version, fingerprint: createHash("sha256").update(text).digest("hex") };
}

/** One DER value: its tag, its minimal definite length (long form from 128 bytes) and its content. */
function der(tag: number, content: Buffer): Buffer {
  const { length } = content;
  const octets: number[] = [];
  for (let rest = length; rest > 0; rest = Math.floor(rest / 256)) octets.unshift(rest % 256);
  const size = length < 128 ? [length] : [0x80 | octets.length, ...octets];
  return Buffer.concat([Buffer.from([tag, ...size]), content]);
}

/**
 * A Fulcio extension `1.3.6.1.4.1.57264.1.<field>` that holds `text`, in DER. A certificate is
 * searched for these exact bytes and its lengths are never decoded, so a truncated, padded or
 * wrong length there does not match.
 */
function extension(field: number, text: string): Buffer {
  const oid = [0x06, 0x0a, 0x2b, 0x06, 0x01, 0x04, 0x01, 0x83, 0xbf, 0x30, 0x01, field];
  return Buffer.concat([Buffer.from(oid), der(0x04, der(0x0c, Buffer.from(text)))]);
}

/**
 * The in-toto statement of a Sigstore bundle, or `undefined` unless the trusted workflow signed it.
 * The transparency log is not consulted, so the 10-minute validity of the certificate is not checked.
 */
export function signedStatement(bundle: unknown, { issuerKey, signer }: Trust = TRUST): unknown {
  const bytes = (...path: (string | number)[]): Buffer =>
    Buffer.from(String(at(bundle, ...path)), "base64");
  try {
    const leaf = new X509Certificate(bytes("verificationMaterial", "certificate", "rawBytes"));
    const payload = bytes("dsseEnvelope", "payload");
    // Field 8 is the token issuer. Field 18 is the workflow that started the run: a workflow that
    // calls the publisher as a reusable one gets the name of the publisher only in the SAN.
    const trusted =
      leaf.verify(createPublicKey(issuerKey)) &&
      leaf.subjectAltName === `URI:${signer}` &&
      leaf.raw.includes(extension(8, OIDC_ISSUER)) &&
      leaf.raw.includes(extension(18, signer)) &&
      at(bundle, "dsseEnvelope", "payloadType") === PAYLOAD_TYPE &&
      verify(
        "sha256",
        Buffer.concat([
          Buffer.from(`DSSEv1 ${PAYLOAD_TYPE.length} ${PAYLOAD_TYPE} ${payload.length} `),
          payload,
        ]),
        leaf.publicKey,
        bytes("dsseEnvelope", "signatures", 0, "sig"),
      );
    return trusted ? JSON.parse(payload.toString("utf8")) : undefined;
  } catch {
    return undefined;
  }
}

/** Whether a bundle says it names an engine, signed or not. */
function claimsIdentity(bundle: unknown): boolean {
  try {
    const payload = Buffer.from(String(at(bundle, "dsseEnvelope", "payload")), "base64");
    return at(JSON.parse(payload.toString("utf8")), "predicateType") === PREDICATE_TYPE;
  } catch {
    return false;
  }
}

async function attestations(fingerprint: string, get: Fetch): Promise<readonly unknown[]> {
  const url = `${ATTESTATIONS}/sha256:${fingerprint}?per_page=100`;
  let reply: unknown;
  try {
    const signal = AbortSignal.timeout(15_000);
    const response = await get(url, { signal, redirect: "error" });
    if (response.status === 404) return [];
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    reply = await response.json();
  } catch (error) {
    throw new InstallError("offline", `Cannot read ${url}: ${messageOf(error)}`);
  }
  return list(at(reply, "attestations")).map((entry) => at(entry, "bundle"));
}

/**
 * The `<version> <target> <sha256> <source_hash>` rows of the engine signed for a skill folder.
 * Throws `offline` when no answer exists and `provenance` or `error` when one cannot be trusted.
 */
export async function resolveEngine(
  skill: string,
  { fetch: get = fetch, trust = TRUST }: ResolveOptions = {},
): Promise<string> {
  const { version, fingerprint } = skillFingerprint(skill);
  const claims = (await attestations(fingerprint, get)).filter(claimsIdentity);
  if (claims.length === 0)
    throw new InstallError("offline", `No engine is signed for the fingerprint ${fingerprint}`);
  const answers = new Set<string>();
  for (const claim of claims) {
    // Other workflows can attest the same subject, so one bad signature does not hide a good one.
    const statement = signedStatement(claim, trust);
    if (statement === undefined) continue;
    if (
      at(statement, "_type") !== STATEMENT_TYPE ||
      at(statement, "predicateType") !== PREDICATE_TYPE
    )
      throw new InstallError(
        "provenance",
        `A signed answer for ${fingerprint} is not an identity statement`,
      );
    const subjects = list(at(statement, "subject"));
    if (!subjects.some((subject) => at(subject, "digest", "sha256") === fingerprint))
      throw new InstallError("provenance", `A signed answer is not for ${fingerprint}`);
    const { sourceHash, assets } = parseContentManifest(at(statement, "predicate"), DOWNLOADS);
    const rows = [...assets].map(([target, { sha256 }]) =>
      [version, target, sha256, sourceHash].join(" "),
    );
    answers.add(rows.sort().join("\n") + "\n");
  }
  const [rows, conflict] = answers;
  if (rows === undefined)
    throw new InstallError("provenance", `No answer for ${fingerprint} has a trusted signature`);
  if (conflict !== undefined)
    throw new InstallError("provenance", `${fingerprint} is signed for more than one engine`);
  return rows;
}

/** Prints the rows. Exit 3 means that no answer is available, 1 that an answer was rejected. */
export async function runResolve(
  [skill = "", expected = ""]: string[],
  options: ResolveOptions = {},
): Promise<number> {
  try {
    const { fingerprint } = skillFingerprint(skill);
    if (fingerprint !== expected)
      throw new InstallError("error", `The launcher computed ${expected}, not ${fingerprint}`);
    process.stdout.write(await resolveEngine(skill, options));
    return 0;
  } catch (error) {
    console.error(`orch: engine fingerprint: ${messageOf(error)}`);
    return error instanceof InstallError && error.reason === "offline" ? 3 : 1;
  }
}

if (import.meta.main) process.exitCode = await runResolve(process.argv.slice(2));
