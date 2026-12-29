import { createHash } from "node:crypto";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";

import { skillFingerprint } from "../../src/installer/fingerprint.ts";
import {
  computeSourceHash,
  snapshotAtCommit,
  sourceInputSelectionPaths,
} from "../engine-source-hash.ts";
import { git } from "./git-ops.ts";
import { createGitHub, type GitHub } from "./github.ts";
import { DEFAULT_CONFIG as CONFIG, type Prebuilt } from "./types.ts";

const WORKFLOW = "engine-publish.yml";
const SKILL = "skills/agent-orchestration";
const POLL_MS = 10_000;
const RUN_POLLS = 30;
const ATTESTATION_POLLS = 5;
// A batch that changes one of these cannot be built or checked ahead of main: engine-publish.yml
// refuses other build workflows, and main's code cannot compute a hash by other rules. The push run
// on main publishes it after it lands.
const PRODUCER_FILES = [
  ".github/workflows/engine-build.yml",
  `.github/workflows/${WORKFLOW}`,
  "engine/tooling/build-identity.ts",
  "engine/tooling/engine-source-hash.ts",
];

export const prebuildable = (repo: string, base: string, candidate: string): boolean =>
  git(repo, ["diff", "--name-only", base, candidate, "--", ...PRODUCER_FILES]) === "";

/** The source hash of a commit, computed by this checkout's code from the commit's Git objects. */
export function candidateSourceHash(repo: string, commit: string): string {
  const selected = sourceInputSelectionPaths();
  const specs = ["engine", ...selected.filter((path) => !path.startsWith("engine/"))];
  const snapshot = snapshotAtCommit(repo, commit, new Map(), specs, new Set(selected));
  return computeSourceHash(snapshot).fullHash;
}

/** The skill identity of a commit, from this checkout's resolver code and the commit's Git objects. */
export function candidateSkillIdentity(repo: string, commit: string): string {
  const dir = mkdtempSync(join(tmpdir(), "land-skill-"));
  try {
    const text = git(repo, ["cat-file", "blob", `${commit}:${SKILL}/SKILL.md`]);
    writeFileSync(join(dir, "SKILL.md"), `${text}\n`);
    mkdirSync(join(dir, "engine-changes"));
    const rows = git(repo, ["ls-tree", "-l", "-z", commit, "--", `${SKILL}/engine-changes/`]);
    for (const row of rows.split("\0")) {
      const [meta = "", path = ""] = row.split("\t");
      const [mode = "", type, , size] = meta.split(/\s+/u);
      if (mode.startsWith("100") && type === "blob" && size === "0")
        writeFileSync(join(dir, "engine-changes", basename(path)), "");
    }
    return skillFingerprint(dir).fingerprint;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** The producer record that guard 4 of engine-publish.yml recomputes from its inputs. */
export function producerRecord(batchRef: string, { artifact, digest }: Prebuilt): string {
  const text = `${batchRef}\n${artifact}\n${digest}\n`;
  return `ao-producer-v1 ${createHash("sha256").update(text).digest("hex")}`;
}

export type PublicationDeps = {
  repo: string;
  github: Pick<
    GitHub,
    "releasePublished" | "identityAttested" | "dispatchWorkflow" | "findDispatchedRun"
  >;
  actions: {
    run: (id: number) => Promise<{ status: string; conclusion?: string | null } | undefined>;
  };
  now: () => number;
  sleep: (ms: number) => Promise<unknown>;
};
type Candidate = Record<"baseSha" | "candidateSha", string> &
  Record<"runId" | "runAttempt", number>;

async function publish(
  deps: PublicationDeps,
  { candidateSha, runId, runAttempt }: Candidate,
  prebuilt: Prebuilt,
  identity: string,
): Promise<void> {
  const { github, actions, now, sleep } = deps;
  const requestId = `land-${runId}-${runAttempt}`;
  const match = { batchId: requestId, sinceMs: now() - 60_000 };
  const { artifact, digest } = prebuilt;
  let id = await github.dispatchWorkflow(WORKFLOW, CONFIG.defaultBranch, match, {
    ref: candidateSha,
    publish: "true",
    land_run_id: String(runId),
    prebuilt_artifact: artifact,
    prebuilt_digest: digest,
    request_id: requestId,
  });
  for (let poll = 0; ; poll++) {
    if (poll === RUN_POLLS) throw new Error(`${WORKFLOW} ${requestId} timed out`);
    await sleep(POLL_MS);
    id ??= await github.findDispatchedRun(WORKFLOW, CONFIG.defaultBranch, match);
    const run = id === undefined ? undefined : await actions.run(id);
    if (run?.status !== "completed") continue;
    if (run.conclusion === "success") break;
    throw new Error(`${WORKFLOW} run ${id} ended with ${run.conclusion}`);
  }
  for (let poll = 1; !(await github.identityAttested(identity)); poll++) {
    if (poll === ATTESTATION_POLLS) throw new Error(`no attestation answers for ${identity}`);
    await sleep(POLL_MS);
  }
}

/**
 * Publishes the engine of a candidate before main moves to it. Returns false when there is nothing to
 * publish, and throws when the publication cannot be confirmed: the caller must then not land.
 */
export async function publishBeforeLanding(
  deps: PublicationDeps,
  candidate: Candidate,
  prebuilt: Prebuilt,
): Promise<boolean> {
  const { repo, github } = deps;
  const { baseSha, candidateSha } = candidate;
  if (!prebuildable(repo, baseSha, candidateSha)) return false;
  if (prebuilt.sourceHash === "") throw new Error("the candidate source hash is unknown");
  const identity = candidateSkillIdentity(repo, candidateSha);
  const published = await github.releasePublished(`engine-src-${prebuilt.sourceHash}`);
  // A release without the attestation of this identity still needs a publication run.
  if (published && (await github.identityAttested(identity))) return false;
  await publish(deps, candidate, prebuilt, identity);
  return true;
}

/** The plan job's step: the candidate source hash, and whether the queue has to build its engine. */
async function main(env: NodeJS.ProcessEnv): Promise<void> {
  const need = (name: string) => {
    const value = env[name] ?? "";
    if (value !== "") return value;
    throw new Error(`set ${name}`);
  };
  const [base, candidate] = [need("BASE_SHA"), need("CANDIDATE_SHA")];
  const github = createGitHub({ repo: need("GITHUB_REPOSITORY"), token: need("GH_TOKEN") });
  const output = need("GITHUB_OUTPUT");
  try {
    const hash = candidateSourceHash(process.cwd(), candidate);
    const build =
      prebuildable(process.cwd(), base, candidate) &&
      !(await github.releasePublished(`engine-src-${hash}`));
    appendFileSync(output, `source_hash=${hash}\nengine_build=${build}\n`);
    console.log(`source_hash=${hash} engine_build=${build}`);
  } catch (error) {
    // The batch is already launched: its suites judge it, and certification refuses an unknown hash.
    console.log(`::warning::no candidate source hash (${String(error).replaceAll("\n", " ")})`);
  }
}

if (import.meta.main) await main(process.env);
