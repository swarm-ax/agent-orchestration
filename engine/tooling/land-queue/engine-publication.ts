import { createHash } from "node:crypto";
import { appendFileSync } from "node:fs";

import {
  computeSourceHash,
  parseAst,
  snapshotAtCommit,
  sourceInputSelectionPaths,
} from "../engine-source-hash.ts";
import { git } from "./git-ops.ts";
import { createGitHub, type GitHub } from "./github.ts";
import { DEFAULT_CONFIG as CONFIG, type Prebuilt } from "./types.ts";

const WORKFLOW = "engine-publish.yml";
const POLL_MS = 10_000;
// Wall-clock time for one publication, inside the 15 minutes of certify-and-land, so that the retry
// state is still saved when it runs out.
export const DEADLINE_MS = 10 * 60_000;
// The land run executes its build workflow from its own commit, not from the batch base.
const LAND_RUN_WORKFLOWS = [".github/workflows/engine-build.yml", `.github/workflows/${WORKFLOW}`];
// A batch that changes one of these cannot be built or checked ahead of main: engine-publish.yml
// refuses other build workflows, and main's code cannot compute a hash by other rules. The queue only
// verifies that its engine builds; the push run on main publishes it after it lands.
const PRODUCER_FILES = [
  ...LAND_RUN_WORKFLOWS,
  "engine/tooling/build-identity.ts",
  "engine/tooling/engine-source-hash.ts",
];

export const prebuildable = (repo: string, base: string, candidate: string): boolean =>
  git(repo, ["diff", "--name-only", base, candidate, "--", ...PRODUCER_FILES]) === "";

/** Whether the land run at `workflowSha` would build the engine with other workflows than `base` has. */
export const staleBuilder = (repo: string, workflowSha: string, base: string): boolean =>
  git(repo, ["diff", "--name-only", workflowSha, base, "--", ...LAND_RUN_WORKFLOWS]) !== "";

/** The content of a commit cannot be hashed: a fault of its pull requests, not of this run. */
export class CandidateDefect extends Error {}
// A RangeError is the stack running out on a source that nests too deep.
const CONTENT_ERROR = /^(?:parse error in|dynamic [\w-]+ pin in) /u;

/** The source hash of a commit, computed by this checkout's code from the commit's Git objects. */
export function candidateSourceHash(repo: string, commit: string): string {
  // A parser that does not load is a setup error: it fails here, before any content is judged.
  parseAst("");
  const selected = sourceInputSelectionPaths();
  const specs = ["engine", ...selected.filter((path) => !path.startsWith("engine/"))];
  const snapshot = snapshotAtCommit(repo, commit, new Map(), specs, new Set(selected));
  if (!snapshot.files.has("engine/src/native.ts"))
    throw new CandidateDefect(`Missing required engine source engine/src/native.ts in ${commit}`);
  try {
    return computeSourceHash(snapshot).fullHash;
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    if (!(error instanceof RangeError) && !CONTENT_ERROR.test(error.message)) throw error;
    throw new CandidateDefect(error.message);
  }
}

/** The producer record that guard 4 of engine-publish.yml recomputes from its inputs. */
export function producerRecord(batchRef: string, { artifact, digest }: Prebuilt): string {
  const text = `${batchRef}\n${artifact}\n${digest}\n`;
  return `ao-producer-v1 ${createHash("sha256").update(text).digest("hex")}`;
}

export type PublicationDeps = {
  repo: string;
  /** GITHUB_SHA of the land run. */
  workflowSha: string;
  github: Pick<GitHub, "releasePublished" | "dispatchWorkflow" | "findDispatchedRun">;
  actions: {
    run: (id: number) => Promise<{ status: string; conclusion?: string | null } | undefined>;
  };
  now: () => number;
  sleep: (ms: number) => Promise<unknown>;
};
type Candidate = Record<"baseSha" | "candidateSha", string> &
  Record<"runId" | "runAttempt", number>;

/** What bounds the publication: its wall-clock end, and the check that precedes its dispatch. */
export type Gate = { deadline: number; confirm: () => Promise<void> };

/** `work`, or a rejection when the wall clock reaches `deadline` first. */
export async function within<T>(now: () => number, deadline: number, work: Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const expired = new Promise<never>((_, reject) => {
    const fail = () => reject(new Error(`${WORKFLOW} timed out`));
    timer = setTimeout(fail, Math.max(0, deadline - now()));
  });
  try {
    return await Promise.race([work, expired]);
  } finally {
    clearTimeout(timer);
  }
}

/** Only a successful publication run confirms: it verifies the signer, source hash and release tag. */
async function publish(
  deps: PublicationDeps,
  { candidateSha, runId, runAttempt }: Candidate,
  prebuilt: Prebuilt,
  { deadline, confirm }: Gate,
): Promise<void> {
  const { github, actions, now, sleep } = deps;
  const requestId = `land-${runId}-${runAttempt}`;
  const match = { batchId: requestId, sinceMs: now() - 60_000 };
  const bounded = <T>(work: Promise<T>) => within(now, deadline, work);
  const { artifact, digest } = prebuilt;
  let id = await bounded(
    github.dispatchWorkflow(
      WORKFLOW,
      CONFIG.defaultBranch,
      { ...match, deadline, confirm },
      {
        ref: candidateSha,
        publish: "true",
        land_run_id: String(runId),
        prebuilt_artifact: artifact,
        prebuilt_digest: digest,
        request_id: requestId,
      },
    ),
  );
  while (now() < deadline) {
    await sleep(POLL_MS);
    id ??= await bounded(github.findDispatchedRun(WORKFLOW, CONFIG.defaultBranch, match));
    const run = id === undefined ? undefined : await bounded(actions.run(id));
    if (run?.status !== "completed") continue;
    if (run.conclusion === "success") return;
    throw new Error(`${WORKFLOW} run ${id} ended with ${run.conclusion}`);
  }
  throw new Error(`${WORKFLOW} ${requestId} timed out`);
}

/**
 * Publishes the engine of a candidate before main moves to it. Returns false when there is nothing to
 * publish, and throws when the publication cannot be confirmed: the caller must then not land.
 */
export async function publishBeforeLanding(
  deps: PublicationDeps,
  candidate: Candidate,
  prebuilt: Prebuilt,
  gate: Gate,
): Promise<boolean> {
  if (!prebuildable(deps.repo, candidate.baseSha, candidate.candidateSha)) return false;
  if (prebuilt.sourceHash === "") throw new Error("the candidate source hash is unknown");
  await publish(deps, candidate, prebuilt, gate);
  return true;
}

/**
 * The plan job's step: the candidate source hash, whether the queue has to build its engine, and
 * whether it keeps that build for the publication or only verifies it.
 */
async function main(env: NodeJS.ProcessEnv): Promise<void> {
  const need = (name: string) => {
    const value = env[name] ?? "";
    if (value !== "") return value;
    throw new Error(`set ${name}`);
  };
  const [base, candidate] = [need("BASE_SHA"), need("CANDIDATE_SHA")];
  const github = createGitHub({ repo: need("GITHUB_REPOSITORY"), token: need("GH_TOKEN") });
  const [output, workflowSha] = [need("GITHUB_OUTPUT"), need("GITHUB_SHA")];
  const ahead = prebuildable(process.cwd(), base, candidate);
  let [hash, defect] = ["", ""];
  try {
    hash = candidateSourceHash(process.cwd(), candidate);
  } catch (error) {
    // Any other error fails the plan job. A defect of the content must not: the suites run, and the
    // queue then splits the batch or ejects the pull request, without ever certifying it.
    if (!(error instanceof CandidateDefect)) throw error;
    console.log(`::warning::${error.message.replaceAll(/[\r\n]+/gu, " ")}`);
    // A batch that changes the producer is hashed by its own rules, after it lands.
    if (ahead) defect = "hash_defect=true\n";
  }
  const current = !staleBuilder(process.cwd(), workflowSha, base);
  const upload =
    ahead && current && hash !== "" && !(await github.releasePublished(`engine-src-${hash}`));
  // The hash of a batch that changes the producer proves nothing here, so it decides nothing either.
  const build = upload || (!ahead && current);
  const flags = `engine_build=${build}\nengine_upload=${upload}\n${defect}`;
  appendFileSync(output, `source_hash=${hash}\n${flags}`);
  console.log(`source_hash=${hash} ${flags.trim().replaceAll("\n", " ")}`);
}

if (import.meta.main) await main(process.env);
