import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { classifyFailure, parseSignatures } from "./classifier.js";
import { safeFile } from "./flaky-artifact.js";
import { artifactLimit, decodeArtifact } from "./github-zip.js";
const pageSize = 100;
const sampleBytes = 16 * 1024 * 1024;
const transientClasses = ["infrastructure", "environment", "intermittent-test"];
async function readJson(request, path) {
    const response = await request(path);
    return (await response.json());
}
async function failedJobs(request, run, attempt) {
    const jobs = new Map();
    for (let page = 1;; page++) {
        const { jobs: batch, total_count: totalCount } = await readJson(request, `${run}/attempts/${attempt}/jobs?per_page=${pageSize}&page=${page}`);
        for (const job of batch) {
            if (!Number.isSafeInteger(job.id) || job.status !== "completed" || jobs.has(job.id))
                return null;
            jobs.set(job.id, job);
        }
        if (jobs.size === totalCount)
            break;
        if (batch.length < pageSize || jobs.size > totalCount)
            return null;
    }
    return [...jobs.values()].filter(({ conclusion }) => conclusion === "failure" || conclusion === "timed_out");
}
async function collectLogs(request, run, download, attempt = 1) {
    const jobs = await failedJobs(request, run, attempt);
    if (jobs === null)
        return null;
    const decoder = new TextDecoder("utf-8", { fatal: true });
    const logs = [];
    const jobSteps = [];
    let remaining = sampleBytes;
    for (const job of jobs) {
        if (!Array.isArray(job.steps) || job.steps.length === 0)
            return null;
        try {
            const bytes = await download(job.id, remaining);
            if (bytes === null || bytes.length > remaining)
                return null;
            remaining -= bytes.length;
            logs.push(decoder.decode(bytes));
            jobSteps.push(job.steps);
        }
        catch {
            return null;
        }
    }
    return { logs, jobSteps };
}
// Artifact listings span attempts. Count older files toward the run-wide
// guard, but only the current attempt can contribute artifact occurrences.
async function artifactFiles(request, run, download, files, all) {
    const seen = new Set();
    let count = 0;
    let total;
    for (let page = 1;; page++) {
        const response = await readJson(request, `/actions/runs/${run.id}/artifacts?per_page=${pageSize}&page=${page}`);
        total ??= response.total_count;
        if (!Number.isSafeInteger(total) ||
            total !== response.total_count ||
            response.artifacts.length > pageSize)
            return false;
        for (const item of response.artifacts) {
            if (!Number.isSafeInteger(item.id) || item.id < 1 || seen.has(item.id))
                return false;
            seen.add(item.id);
            if (!/^swarmready-flaky-recovery(?:-[A-Za-z0-9._-]{1,64})?$/u.test(item.name))
                continue;
            if (++count > 32 ||
                item.expired !== false ||
                !Number.isSafeInteger(item.size_in_bytes) ||
                item.size_in_bytes < 1 ||
                item.size_in_bytes > artifactLimit)
                return false;
            const created = Date.parse(item.created_at);
            // A newer attempt could start during pagination or just after a push retry.
            if (!(created >= Date.parse(run.created_at) && created <= Date.parse(run.updated_at ?? "")))
                return false;
            const started = Date.parse(run.run_started_at ?? "");
            if (run.run_attempt > 1 && !(started > Date.parse(run.created_at) && created !== started))
                return false;
            const bytes = await download(item.id, artifactLimit);
            if (bytes === null || bytes.length !== item.size_in_bytes)
                return false;
            const artifact = decodeArtifact(bytes);
            if (artifact === null)
                return false;
            for (const { file } of artifact.entries) {
                all.add(file);
                if (run.run_attempt === 1 || created > started)
                    files.add(file);
            }
        }
        if (seen.size === total)
            return true;
        if (response.artifacts.length < pageSize || seen.size > total)
            return false;
    }
}
function marked(body, marker) {
    return body?.split(/\r?\n/u).includes(marker) === true;
}
async function* pages(request, path) {
    for (let page = 1;; page++) {
        const batch = await readJson(request, `${path}per_page=${pageSize}&page=${page}`);
        yield* batch;
        if (batch.length < pageSize)
            return;
    }
}
async function reportFiles(request, run, previous, current) {
    const files = new Set([...previous, ...current]);
    if (files.size === 0)
        return;
    const reports = [...files].sort().map((file) => {
        const hash = createHash("sha256").update(file).digest("hex");
        const attempts = [];
        if (previous.has(file))
            attempts.push(run.run_attempt - 1);
        if (current.has(file))
            attempts.push(run.run_attempt);
        return {
            title: `Flaky test: ${file}`,
            marker: `<!-- swarmready-ci-test:${hash} -->`,
            occurrences: attempts.map((sourceAttempt) => ({
                marker: `<!-- flaky-occurrence:${run.id}:${sourceAttempt}:${hash} -->`,
                sourceAttempt,
            })),
            issue: null,
        };
    });
    for await (const issue of pages(request, "/issues?state=all&labels=flaky-test&")) {
        if (issue.pull_request !== undefined)
            continue;
        for (const report of reports) {
            if (issue.title !== report.title && !marked(issue.body, report.marker))
                continue;
            const previous = report.issue;
            if (previous === null ||
                (previous.state === "closed" && issue.state === "open") ||
                (previous.state === issue.state && previous.number > issue.number))
                report.issue = issue;
        }
    }
    for (const { title, marker, occurrences, issue } of reports) {
        let pending = occurrences;
        if (issue !== null) {
            pending = pending.filter((item) => !marked(issue.body, item.marker));
            if (pending.length === 0)
                continue;
            for await (const comment of pages(request, `/issues/${issue.number}/comments?`)) {
                pending = pending.filter((item) => !marked(comment.body, item.marker));
                if (pending.length === 0)
                    break;
            }
            if (pending.length === 0)
                continue;
        }
        const body = pending
            .map((item) => `${item.marker}\n\nReview intermittent test evidence in Actions run ${run.id}, attempt ${item.sourceAttempt}.`)
            .join("\n\n");
        if (issue === null) {
            await request("/issues", { title, labels: ["flaky-test"], body: `${marker}\n${body}` });
            continue;
        }
        const path = `/issues/${issue.number}`;
        if (issue.state === "closed")
            await request(path, { state: "open" }, "PATCH");
        await request(path + "/comments", { body });
    }
}
async function record(run, request, download, summarize, testIds) {
    const previous = new Set();
    const current = new Set();
    const logFiles = run.conclusion === "success" ? previous : current;
    for (const id of testIds) {
        const file = id.split("::")[0];
        if (!safeFile(file)) {
            summarize(`Skipped flaky-test reporting for run ${run.id}. Check the test ID paths.`);
            return;
        }
        logFiles.add(file);
    }
    const all = new Set(logFiles);
    try {
        if (!(await artifactFiles(request, run, download, current, all))) {
            summarize(`Skipped flaky-test reporting for run ${run.id}. Check artifact sizes, attempts and schema.`);
            return;
        }
    }
    catch {
        summarize(`Skipped flaky-test reporting for run ${run.id}. Check artifact access.`);
        return;
    }
    if (all.size > 5) {
        summarize(`Skipped flaky-test reporting for run ${run.id}. Inspect the systemic failure across ${all.size} files (limit 5).`);
        return;
    }
    await reportFiles(request, run, previous, current);
}
function trusted(run, options) {
    return (run.id === options.runId &&
        Number.isSafeInteger(run.id) &&
        run.id > 0 &&
        run.status === "completed" &&
        Number.isSafeInteger(run.run_attempt) &&
        run.run_attempt >= 1 &&
        (options.attempt === undefined || options.attempt === run.run_attempt) &&
        run.head_repository?.full_name === options.repository &&
        options.workflowPaths.includes(run.path));
}
function isFirstFailure(run, options) {
    return (trusted(run, options) &&
        run.run_attempt === 1 &&
        run.event !== "merge_group" &&
        (run.conclusion === "failure" ||
            (run.conclusion === "timed_out" && run.event === "pull_request")));
}
const commitSha = /^[0-9a-f]{40}$/u;
async function headSkipReason(run, branch, request) {
    if (run.event === "pull_request") {
        const pr = run.pull_requests?.length === 1 ? run.pull_requests[0]?.number : undefined;
        if (pr === undefined || !Number.isSafeInteger(pr) || pr < 1) {
            return "the run has no unique pull request association";
        }
        const { state, head } = await readJson(request, `/pulls/${pr}`);
        if (state !== "open")
            return `PR #${pr} is closed`;
        if (head.ref !== branch ||
            head.repo?.full_name !== run.head_repository?.full_name ||
            !commitSha.test(head.sha)) {
            return `the head of PR #${pr} could not be verified`;
        }
        return head.sha === run.head_sha ? null : `PR #${pr} now has head ${head.sha}`;
    }
    if (run.event === "push") {
        const { commit } = await readJson(request, `/branches/${encodeURIComponent(branch)}`);
        if (!commitSha.test(commit.sha))
            return "the current branch head could not be verified";
        return commit.sha === run.head_sha ? null : `the branch now has head ${commit.sha}`;
    }
    if (run.event === "schedule" || run.event === "workflow_dispatch")
        return null;
    return "the run was triggered by an unsupported event";
}
async function freshnessSkipReason(run, request) {
    const branch = run.head_branch;
    if (typeof branch !== "string" ||
        branch === "" ||
        !commitSha.test(run.head_sha) ||
        !Number.isSafeInteger(run.workflow_id) ||
        run.workflow_id < 1 ||
        !Number.isSafeInteger(run.run_number) ||
        run.run_number < 1 ||
        !Number.isFinite(Date.parse(run.created_at))) {
        return "the run has incomplete head or workflow metadata";
    }
    try {
        const headReason = await headSkipReason(run, branch, request);
        if (headReason !== null)
            return headReason;
        // Include runs created in the same second and use the workflow's monotonic run number.
        const query = new URLSearchParams({
            branch,
            created: `>=${run.created_at}`,
            per_page: String(pageSize),
        });
        let sawCurrent = false;
        // GitHub caps filtered workflow run listings at 1,000 results.
        for (let page = 1; page <= 10; page++) {
            const { workflow_runs: batch, total_count: totalCount } = await readJson(request, `/actions/workflows/${run.workflow_id}/runs?${query}&page=${page}`);
            for (const candidate of batch) {
                if (candidate.head_branch !== branch ||
                    candidate.head_repository?.full_name !== run.head_repository?.full_name)
                    continue;
                if (candidate.id === run.id)
                    sawCurrent = true;
                if (candidate.run_number > run.run_number && Number.isSafeInteger(candidate.id)) {
                    return `newer workflow run ${candidate.id} exists on the same head branch`;
                }
            }
            if (batch.length + (page - 1) * pageSize === totalCount && totalCount < 1000 && sawCurrent) {
                return null;
            }
            if (batch.length < pageSize)
                break;
        }
    }
    catch {
        return "the current head or newer workflow runs could not be verified";
    }
    return "the workflow run listing was incomplete";
}
export async function recover(options, request, download, summarize, downloadArtifact = () => Promise.resolve(null)) {
    const path = `/actions/runs/${options.runId}`;
    const run = await readJson(request, path);
    if (!trusted(run, options))
        return;
    // Green first attempts cost a runner only with explicit opt-in. A successful
    // rerun can also confirm intermittent evidence from the preceding attempt.
    if (run.conclusion === "success") {
        if (options.operation === "recover" ||
            (run.run_attempt === 1 && options.recordGreenArtifacts !== true) ||
            !(run.event === "pull_request" ||
                run.event === "merge_group" ||
                (run.event === "push" && run.head_branch === options.defaultBranch)))
            return;
        let ids = [];
        if (run.run_attempt > 1) {
            const prior = await collectLogs(request, path, download, run.run_attempt - 1);
            if (prior === null) {
                summarize("Skipped flaky-test reporting. Check previous attempt logs.");
                return;
            }
            const result = classifyFailure({ complete: true, ...prior }, options.signatures);
            if (result.classification === "intermittent-test")
                ids = result.testIds;
        }
        await record(run, request, downloadArtifact, summarize, ids);
        return;
    }
    if (options.operation === "record")
        return;
    if (run.event === "merge_group") {
        summarize("Skipped post-run recovery. Requeue the pull request after merge queue eviction.");
        return;
    }
    if (!isFirstFailure(run, options))
        return;
    const sample = await collectLogs(request, path, download);
    const result = classifyFailure(sample === null ? { complete: false, logs: [] } : { complete: true, ...sample }, options.signatures);
    if (result.classification === "functional-defect" ||
        !(options.retryClasses ?? transientClasses).includes(result.classification)) {
        summarize(result.summary);
        return;
    }
    const current = await readJson(request, path);
    if (!isFirstFailure(current, options) ||
        current.event !== run.event ||
        current.conclusion !== run.conclusion ||
        current.head_sha !== run.head_sha ||
        current.path !== run.path) {
        summarize(result.summary);
        return;
    }
    const skipReason = await freshnessSkipReason(current, request);
    if (skipReason !== null) {
        summarize(`Skipped CI recovery for run ${current.id}: ${skipReason}.`);
        return;
    }
    summarize(result.summary);
    await request(`${path}/rerun-failed-jobs`, {});
    if (result.classification === "intermittent-test" &&
        current.event === "push" &&
        current.head_branch === options.defaultBranch &&
        current.head_repository?.full_name === options.repository) {
        await record(current, request, downloadArtifact, summarize, result.testIds);
    }
}
async function readBytes(response, maxBytes) {
    if (response.body === null)
        return null;
    const reader = response.body.getReader();
    const chunks = [];
    let size = 0;
    try {
        for (;;) {
            const { done, value } = await reader.read();
            if (done)
                break;
            size += value.byteLength;
            if (size > maxBytes)
                return null;
            chunks.push(value);
        }
        return Buffer.concat(chunks, size);
    }
    finally {
        await reader.cancel();
        reader.releaseLock();
    }
}
async function main() {
    const { GITHUB_API_URL, GITHUB_EVENT_PATH, GITHUB_REPOSITORY, GH_TOKEN, SWARMREADY_CI_WORKFLOW_PATHS, SWARMREADY_CI_RETRY_CLASSES, } = process.env;
    if (GITHUB_API_URL === undefined ||
        GITHUB_API_URL === "" ||
        GITHUB_EVENT_PATH === undefined ||
        GITHUB_EVENT_PATH === "" ||
        GITHUB_REPOSITORY === undefined ||
        GITHUB_REPOSITORY === "" ||
        GH_TOKEN === undefined ||
        GH_TOKEN === "" ||
        SWARMREADY_CI_WORKFLOW_PATHS === undefined ||
        SWARMREADY_CI_WORKFLOW_PATHS === "") {
        throw new Error("Run the recovery adapter from the CI recovery workflow template with its environment configured.");
    }
    const event = JSON.parse(await readFile(GITHUB_EVENT_PATH, "utf8"));
    const operation = process.env.SWARMREADY_CI_OPERATION ?? "recover";
    if (operation !== "recover" && operation !== "record")
        throw new Error("Set SWARMREADY_CI_OPERATION to recover or record.");
    if (event.action !== "completed" ||
        event.workflow_run.head_repository?.full_name !== GITHUB_REPOSITORY ||
        !Number.isSafeInteger(event.workflow_run.run_attempt))
        return;
    if (!Number.isSafeInteger(event.workflow_run.id) || event.workflow_run.id < 1) {
        throw new Error("Use a workflow_run completion event with a valid run ID.");
    }
    const request = async (path, data, method) => {
        const response = await fetch(`${GITHUB_API_URL}/repos/${GITHUB_REPOSITORY}${path}`, {
            method: method ?? (data === undefined ? "GET" : "POST"),
            headers: {
                accept: "application/vnd.github+json",
                authorization: `Bearer ${GH_TOKEN}`,
                "content-type": "application/json",
                "x-github-api-version": "2022-11-28",
            },
            ...(data === undefined ? {} : { body: JSON.stringify(data) }),
            redirect: "manual",
            signal: AbortSignal.timeout(15_000),
        });
        if (!response.ok &&
            !((path.endsWith("/logs") || path.endsWith("/zip")) && response.status === 302)) {
            await response.body?.cancel();
            throw new Error(`GitHub API returned HTTP ${response.status}. Check run access and the template permissions.`);
        }
        return response;
    };
    const download = async (path, maxBytes) => {
        const response = await request(path);
        if (response.status === 200 && path.endsWith("/logs"))
            return readBytes(response, maxBytes);
        const location = response.headers.get("location");
        await response.body?.cancel();
        if (response.status !== 302 || location === null || new URL(location).protocol !== "https:")
            return null;
        const log = await fetch(location, { redirect: "error", signal: AbortSignal.timeout(30_000) });
        if (log.status === 200)
            return readBytes(log, maxBytes);
        await log.body?.cancel();
        return null;
    };
    const signaturePath = process.argv[2];
    const signatures = signaturePath === undefined
        ? []
        : parseSignatures(JSON.parse(await readFile(signaturePath, "utf8")));
    const configuredClasses = SWARMREADY_CI_RETRY_CLASSES?.split(",").map((name) => name.trim());
    const retryClasses = configuredClasses === undefined
        ? transientClasses
        : transientClasses.filter((name) => configuredClasses.includes(name));
    if (configuredClasses !== undefined && new Set(configuredClasses).size !== retryClasses.length) {
        throw new Error("Set SWARMREADY_CI_RETRY_CLASSES to a comma-separated list of supported transient classes.");
    }
    await recover({
        operation,
        attempt: event.workflow_run.run_attempt,
        recordGreenArtifacts: process.env.SWARMREADY_CI_RECORD_GREEN === "true",
        runId: event.workflow_run.id,
        repository: GITHUB_REPOSITORY,
        defaultBranch: event.repository.default_branch,
        workflowPaths: SWARMREADY_CI_WORKFLOW_PATHS.split(",").map((path) => path.trim()),
        signatures,
        retryClasses,
    }, request, (id, max) => download(`/actions/jobs/${id}/logs`, max), console.log, (id, max) => download(`/actions/artifacts/${id}/zip`, max));
}
if (import.meta.main) {
    await main().catch((error) => {
        console.error(`${String(error).replaceAll(/\s+/gu, " ")} Run from the trusted recovery workflow or check its job log.`);
        process.exitCode = 1;
    });
}
