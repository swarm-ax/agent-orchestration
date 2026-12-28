import { createHash } from "node:crypto";
import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import process from "node:process";

import { pythonRegex } from "../parity/regex.ts";
import { messageOf } from "./files.ts";
import { InstallError, isVersion, parseContentManifest } from "./manifest.ts";
import { TRUST, type Trust } from "./sigstore-anchors.ts";
import { at, list, verifyBundle } from "./sigstore.ts";

const REPOSITORY = "swarm-ax/agent-orchestration";
const DOWNLOADS = `https://github.com/${REPOSITORY}/releases/download`;
const ATTESTATIONS = `https://api.github.com/repos/${REPOSITORY}/attestations`;
/** The publisher attests the `manifest.json` of the content release as the predicate of this type. */
export const PREDICATE_TYPE = `https://github.com/${REPOSITORY}/engine-identity/v1`;
const STATEMENT_TYPE = "https://in-toto.io/Statement/v1";
/** The launcher's name for the Node bundle, next to the native targets. */
const NODE_BUNDLE = "node-bundle";
const MARKER = pythonRegex("\\A[0-9a-f]{12,64}\\Z");
const VERSION_LINE = pythonRegex('\\A  version: *"([0-9.]+)" *\\Z');

/** No reply, as opposed to a reply without an engine. */
class Unreachable extends InstallError {
  constructor(message: string) {
    super("offline", message);
  }
}

type Fetch = (url: string, init: RequestInit) => Promise<Response>;
export type ResolveOptions = { fetch?: Fetch; trust?: Trust };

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

/** The in-toto statement of a Sigstore bundle. Throws `provenance` unless the trusted workflow signed it. */
export function signedStatement(bundle: unknown, trust: Trust = TRUST): unknown {
  try {
    return JSON.parse(verifyBundle(bundle, trust).toString("utf8"));
  } catch (error) {
    if (error instanceof InstallError) throw error;
    throw new InstallError("provenance", "The bundle is malformed");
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
    throw new Unreachable(`Cannot read ${url}: ${messageOf(error)}`);
  }
  return list(at(reply, "attestations")).map((entry) => at(entry, "bundle"));
}

/**
 * The `<version> <target> <sha256> <source_hash> <bytes>` rows of the engine signed for a skill folder.
 * Throws `offline` when no answer exists or the network gives none, and `provenance` or `error` when one cannot be trusted.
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
  const rejections = new Set<string>();
  for (const claim of claims) {
    // Other workflows can attest the same subject, so one bad signature does not hide a good one.
    let statement: unknown;
    try {
      statement = signedStatement(claim, trust);
    } catch (error) {
      rejections.add(messageOf(error));
      continue;
    }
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
    const { sourceHash, assets, node } = parseContentManifest(
      at(statement, "predicate"),
      DOWNLOADS,
    );
    const rows = [...assets, [NODE_BUNDLE, node] as const].map(([target, { sha256, bytes }]) =>
      [version, target, sha256, sourceHash, bytes].join(" "),
    );
    answers.add(rows.sort().join("\n") + "\n");
  }
  const [rows, conflict] = answers;
  if (rows === undefined)
    throw new InstallError(
      "provenance",
      `No answer for ${fingerprint} has a trusted signature: ${[...rejections].join("; ")}`,
    );
  if (conflict !== undefined)
    throw new InstallError("provenance", `${fingerprint} is signed for more than one engine`);
  return rows;
}

/** Prints the rows. Exit 3 means that there is no answer, 4 that none could be read, 1 that one was rejected. */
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
    if (error instanceof Unreachable) return 4;
    return error instanceof InstallError && error.reason === "offline" ? 3 : 1;
  }
}

if (import.meta.main) process.exitCode = await runResolve(process.argv.slice(2));
