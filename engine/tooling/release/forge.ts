import { spawnSync } from "node:child_process";

export type Forge = {
  released(tag: string): boolean;
  publish(tag: string, notes: string, assets: string[]): void;
  latest(tag: string): void;
  download(tag: string, dir: string): void;
};

/** GitHub releases of `repository` through the gh CLI, which reads its token from GH_TOKEN. */
export function githubForge(repository: string): Forge {
  const gh = (...args: string[]): [error: string, out: string] => {
    const result = spawnSync("gh", [...args, "--repo", repository], { encoding: "utf8" });
    if (result.error !== undefined) return [result.error.message, ""];
    if (result.status === 0) return ["", result.stdout];
    const stderr = result.stderr.trim();
    return [stderr === "" ? `exit ${result.status}` : stderr, ""];
  };
  const must = (...args: string[]) => {
    const [error] = gh(...args);
    if (error !== "") throw new Error(`gh ${args.slice(0, 3).join(" ")}: ${error}`);
  };
  return {
    released(tag) {
      const [error, out] = gh("release", "view", tag, "--json", "isDraft");
      if (error !== "" && !error.includes("release not found"))
        throw new Error(`gh release view ${tag}: ${error}`);
      // gh uploads the assets to a draft and publishes it last, so a draft may lack some.
      return error === "" && (JSON.parse(out) as { isDraft: boolean }).isDraft === false;
    },
    publish(tag, notes, assets) {
      const options = ["--verify-tag", "--latest=false", "--title", tag, "--notes", notes];
      must("release", "create", tag, ...assets, ...options);
    },
    latest: (tag) => must("release", "edit", tag, "--latest"),
    download: (tag, dir) => must("release", "download", tag, "--dir", dir),
  };
}

/** A workflow run as the forge reports it; `conclusion` is "" until the run completes. */
export type Run = { id: number; status: string; conclusion: string; head: string };

/** An answer worth asking again for: a rate limit, a server error or a timeout. `wait` is in ms, when known. */
export class Busy extends Error {
  readonly wait: number | undefined;
  constructor(message: string, wait?: number) {
    super(message);
    this.wait = wait;
  }
}

/** The workflow runs on main of the repository in the current directory. */
export type Actions = {
  /** Starts `workflow` on main and returns the id of its run, when the forge reports it. */
  dispatch(workflow: string, inputs: Record<string, string>): number | undefined;
  /** The newest workflow_dispatch runs of `workflow` on main, newest first. */
  runs(workflow: string): Run[];
  run(id: number): Run;
  /** The logs of the failed jobs of run `id`. */
  logs(id: number): string;
};

const runOf = (raw: Record<string, unknown>): Run => ({
  id: Number(raw.id),
  status: String(raw.status),
  conclusion: typeof raw.conclusion === "string" ? raw.conclusion : "",
  head: String(raw.head_sha),
});

function answer(what: string, stdout: string): string {
  const gap = /\r?\n\r?\n/u.exec(stdout);
  const head = stdout.slice(0, gap?.index ?? stdout.length);
  const body = gap === null ? "" : stdout.slice(gap.index + gap[0].length);
  const status = Number(/^HTTP\/\S+ (\d{3})/u.exec(head)?.[1] ?? 0);
  if (status >= 200 && status < 300) return body;
  const header = (name: string) => new RegExp(`^${name}: *(\\d+)`, "imu").exec(head)?.[1];
  const [after, remaining, reset] = [
    "retry-after",
    "x-ratelimit-remaining",
    "x-ratelimit-reset",
  ].map(header);
  const reason = `${what}: HTTP ${status} ${body.replaceAll(/\s+/gu, " ").trim().slice(0, 200)}`;
  if (after !== undefined) throw new Busy(reason, Number(after) * 1000);
  if (remaining === "0" && reset !== undefined)
    throw new Busy(reason, Math.max(0, Number(reset) * 1000 - Date.now()));
  // A secondary rate limit without a header: GitHub asks to wait at least a minute.
  if (status === 429 || (status === 403 && /rate limit/iu.test(body)))
    throw new Busy(reason, 60_000);
  if (status >= 500) throw new Busy(reason);
  throw new Error(reason);
}

/** GitHub Actions through `gh api`, which reads its token from GH_TOKEN or its login. */
export function githubActions(timeout = 60_000): Actions {
  const api = (path: string, body?: object): string => {
    const post = body === undefined ? [] : ["--method", "POST", "--input", "-"];
    const args = [
      "api",
      "--include",
      "--allow-escape-sequences",
      ...post,
      `repos/{owner}/{repo}/${path}`,
    ];
    const input = body === undefined ? "" : JSON.stringify(body);
    const result = spawnSync("gh", args, { encoding: "utf8", input, timeout, maxBuffer: 1 << 28 });
    const what = `gh api ${path.split("?")[0]}`;
    if (result.error !== undefined) throw new Busy(`${what}: ${result.error.message}`);
    if (!result.stdout.startsWith("HTTP/")) throw new Error(`${what}: ${result.stderr.trim()}`);
    return answer(what, result.stdout);
  };
  const json = (path: string) => JSON.parse(api(path)) as Record<string, unknown>;
  return {
    dispatch(workflow, inputs) {
      const body = { ref: "main", inputs, return_run_details: true };
      const text = api(`actions/workflows/${workflow}/dispatches`, body).trim();
      const id =
        text === "" ? undefined : (JSON.parse(text) as Record<string, unknown>).workflow_run_id;
      return typeof id === "number" ? id : undefined;
    },
    runs(workflow) {
      const query = "event=workflow_dispatch&branch=main&per_page=20";
      const { workflow_runs: runs } = json(`actions/workflows/${workflow}/runs?${query}`);
      return (runs as Record<string, unknown>[]).map(runOf);
    },
    run: (id) => runOf(json(`actions/runs/${id}`)),
    logs(id) {
      const { jobs } = json(`actions/runs/${id}/jobs?filter=latest`);
      return (jobs as { id: number; conclusion: unknown }[])
        .filter((job) => job.conclusion === "failure")
        .map((job) => api(`actions/jobs/${job.id}/logs`))
        .join("\n");
    },
  };
}
