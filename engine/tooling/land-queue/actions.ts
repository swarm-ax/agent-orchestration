import {
  dependencyInstallOutput,
  diagnoseDependencyInstall,
  isDependencyInstall,
} from "./dependency-download.ts";
import type { FailureAnnotation } from "./failure-paths.ts";
import { redact } from "./git-ops.ts";
import { DEFAULT_CONFIG as CONFIG, type StepObservation } from "./types.ts";

const API = "https://api.github.com";
const HOOK_SUITES = [...CONFIG.requiredSuites, ...CONFIG.optionalSuites];
const AGGREGATES = [
  "validate / require-behaviour",
  "typescript / typescript",
  "typescript / ts-queue-verify",
  "native-engine / Native engine (ubuntu-22.04)",
];
const LOST = /lost communication|received a shutdown signal|not acquired by Runner|No space left/iu;
const FINE = [null, "success", "skipped", "neutral"];
// The engine-build steps that compile or check the candidate. Other steps default to infrastructure
// unless a dependency install has a diagnosed defect.
export const COMPILE_STEPS = [
  "Build the targets of this leg",
  "Verify executable identities and smoke-test musl and Node",
  "Write verified content manifest",
];

export type Results = Record<string, "success" | "failure" | "cancelled" | "skipped">;
type Outcome = { name: string; conclusion: string | null };
type RawJob = Outcome & { id: number; html_url: string; steps: Outcome[] };
export type Job = Omit<RawJob, "id"> & {
  notes: string[];
  annotationsUnavailable: boolean;
  annotations?: FailureAnnotation[];
  dependencyInstallFailure?: NonNullable<ReturnType<typeof diagnoseDependencyInstall>>;
  id?: number;
};
type Run = { status: string; run_attempt: number; conclusion?: string | null };
export type Actions = {
  run: (id: number) => Promise<Run | undefined>;
  badJobs: (id: number) => Promise<Job[]>;
  hasActiveSiblings?: (id: number, failedSuite: string) => Promise<boolean>;
  jobLogTail?: (id: number) => Promise<string>;
};
type Transport = (url: string, init: RequestInit) => Promise<Response>;

export function createActions(slug: string, token: string, transport: Transport = fetch): Actions {
  const headers = { accept: "application/vnd.github+json", authorization: `Bearer ${token}` };
  async function get<T>(url: string, retries = 3): Promise<{ body: T; link: string } | undefined> {
    let status: number | "network" = "network";
    try {
      const response = await transport(url, { headers, signal: AbortSignal.timeout(30_000) });
      if (response.status === 404) return undefined;
      if (response.ok) {
        const link = response.headers.get("link") ?? "";
        return { body: (await response.json()) as T, link };
      }
      status = response.status;
    } catch {
      status = "network";
    }
    if (retries > 0 && (status === "network" || status >= 500)) return get<T>(url, retries - 1);
    throw new Error(`GitHub GET ${url} failed (${status})`);
  }
  const repo = `${API}/repos/${slug}`;
  async function annotate(job: RawJob): Promise<Job> {
    const steps = job.steps.filter(({ conclusion }) => conclusion === "failure");
    const notes: string[] = [];
    const annotations: FailureAnnotation[] = [];
    const done = async (annotationsUnavailable: boolean): Promise<Job> => {
      const { name, conclusion, html_url } = job;
      const install = steps.length === 1 && steps.some(isDependencyInstall);
      const diagnosis = install ? diagnoseDependencyInstall(notes.join("\n")) : undefined;
      const log =
        install && diagnosis === undefined ? await jobLogTail(job.id).catch(() => "") : "";
      const dependencyInstallFailure =
        diagnosis ?? diagnoseDependencyInstall(dependencyInstallOutput(log));
      return {
        name,
        conclusion,
        html_url,
        steps,
        notes,
        annotationsUnavailable,
        annotations,
        id: job.id,
        ...(dependencyInstallFailure && { dependencyInstallFailure }),
      };
    };
    let url = `${repo}/check-runs/${job.id}/annotations?per_page=100`;
    try {
      for (let page = 1; page <= 10; page++) {
        const found = await get<FailureAnnotation[]>(url);
        if (found === undefined) break;
        notes.push(...found.body.map(({ message }) => message ?? ""));
        annotations.push(...found.body);
        if (!found.link.includes('rel="next"')) return await done(false);
        const next = /<([^<>]*)>[^,<]*rel="next"/u.exec(found.link)?.[1] ?? "";
        if (!next.startsWith(`${API}/`)) break;
        url = next;
      }
    } catch {
      return done(true);
    }
    return done(true);
  }
  async function jobLogTail(id: number): Promise<string> {
    const response = await transport(`${repo}/actions/jobs/${id}/logs`, {
      headers,
      signal: AbortSignal.timeout(30_000),
    });
    if (!response.ok || response.body === null) throw new Error("job log unavailable");
    const reader = response.body.getReader();
    const size = 256 * 1024;
    const tail = new Uint8Array(size);
    let written = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      const bytes = value.subarray(Math.max(0, value.length - size));
      const start = (written + value.length - bytes.length) % size;
      const first = Math.min(bytes.length, size - start);
      tail.set(bytes.subarray(0, first), start);
      tail.set(bytes.subarray(first), 0);
      written += value.length;
    }
    const start = written >= size ? written % size : 0;
    const length = Math.min(written, size);
    const decoder = new TextDecoder();
    return (
      decoder.decode(tail.subarray(start, Math.min(size, start + length)), { stream: true }) +
      decoder.decode(tail.subarray(0, Math.max(0, start + length - size)))
    );
  }
  return {
    run: async (id) => (await get<Run>(`${repo}/actions/runs/${id}`))?.body,
    jobLogTail,
    async badJobs(id) {
      const url = `${repo}/actions/runs/${id}/jobs?filter=latest&per_page=100`;
      const page = (await get<{ total_count: number; jobs: RawJob[] }>(url))?.body;
      if (page === undefined || !(page.total_count <= page.jobs.length))
        throw new Error(`incomplete job list for run ${id}`);
      return Promise.all(
        page.jobs.filter(({ conclusion }) => !FINE.includes(conclusion)).map(annotate),
      );
    },
    async hasActiveSiblings(id, failedSuite) {
      const url = `${repo}/actions/runs/${id}/jobs?filter=latest&per_page=100`;
      try {
        const page = (await get<{ total_count: number; jobs: RawJob[] }>(url))?.body;
        if (page === undefined || !(page.total_count <= page.jobs.length)) return true;
        const self = `on-fail-${failedSuite}`;
        if (page.jobs.some((job) => job.name !== self && job.conclusion === null)) return true;
        const done = new Set(
          page.jobs.filter((job) => job.conclusion !== null).map((job) => job.name),
        );
        return HOOK_SUITES.some((suite) => suite !== failedSuite && !done.has(`on-fail-${suite}`));
      } catch {
        return true;
      }
    },
  };
}

export function jobConclusion(job: Job): StepObservation["conclusion"] {
  const timedOut =
    job.conclusion === "timed_out" ||
    job.notes.some((note) => /maximum execution time/u.test(note));
  if (timedOut) return job.steps.length === 0 ? "timed_out" : "failure";
  return job.conclusion === "failure" ? "failure" : "cancelled";
}

export function failedJobs(jobs: readonly Job[], suites?: readonly string[]): Job[] {
  const scoped =
    suites === undefined
      ? jobs
      : jobs.filter((job) => suites.some((suite) => job.name.startsWith(`${suite} / `)));
  const failures = scoped.filter((job) => jobConclusion(job) !== "cancelled");
  const own = failures.filter((job) => !AGGREGATES.includes(job.name));
  return own.length > 0 ? own : failures;
}

function observeJob(suite: string, job: Job): StepObservation {
  const noted = (pattern: RegExp) => job.notes.some((note) => pattern.test(note));
  const unknown = job.annotationsUnavailable;
  const { steps } = job;
  const conclusion = jobConclusion(job);
  if (conclusion !== "failure")
    return { suite, role: "suite", conclusion, infrastructure: unknown };
  const upload = steps.length > 0 && steps.every(({ name }) => name.startsWith("Upload "));
  const install = steps.length === 1 && steps.some(isDependencyInstall);
  const diagnosis = install
    ? (job.dependencyInstallFailure ?? diagnoseDependencyInstall(job.notes.join("\n")))
    : undefined;
  const setup =
    suite === "engine-build" &&
    diagnosis !== "defect" &&
    !steps.some(({ name }) => COMPILE_STEPS.includes(name));
  return {
    suite,
    role: upload && !unknown ? "artifact-upload" : "suite",
    conclusion: "failure",
    infrastructure:
      unknown || setup || steps.length === 0 || noted(LOST) || diagnosis === "network",
    oom: noted(/^Process completed with exit code 137\b/u),
  };
}

export function observeJobs(results: Results, jobs: Job[]): StepObservation[] {
  return Object.entries(results).flatMap(([suite, result]): StepObservation[] => {
    if (result === "success" || result === "skipped")
      return [{ suite, role: "suite", conclusion: result }];
    const bad = jobs.filter((job) => job.name.startsWith(`${suite} / `));
    const own = bad.filter((job) => !AGGREGATES.includes(job.name));
    const seen = (own.length > 0 ? own : bad).map((job) => observeJob(suite, job));
    const failed = seen.filter((step) => step.conclusion !== "cancelled");
    if (failed.length > 0) return failed;
    if (seen.length > 0) return seen;
    return [{ suite, role: "suite", conclusion: result, infrastructure: true }];
  });
}

export function scrub(text: string, secrets: readonly string[] = []): string {
  const exact = secrets.filter((secret) => secret !== "").sort((a, b) => b.length - a.length);
  const masked = exact
    .reduce((rest, secret) => rest.replaceAll(secret, "***"), text)
    .replaceAll(/\b(?:gh[pousr]|github_pat)_\w+(?:[.-]\w+)*/gu, "***")
    .replaceAll(/(\bauthorization:\s*(?:basic|bearer)\s+)[^\s'"]+/giu, "$1***");
  return redact(masked);
}
