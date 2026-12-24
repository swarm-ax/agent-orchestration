import { stripVTControlCharacters } from "node:util";

import { Busy, type Actions, type Run } from "./forge.ts";
import { gitAt, isAncestor, type Git } from "./git.ts";
import { planRelease, releaseCut } from "./plan.ts";
import { Failure } from "./publish.ts";

export type Request = {
  repo: string;
  remote: string;
  /** Without it the workflow runs as a dry run: nothing is pushed or published and stable does not move. */
  publish: boolean;
  /** After a rollback: a later commit of main that fixes the rolled-back release (release.yml's `fixed`). */
  fixed?: string | undefined;
  /** A rollback to this release tag (release-back.yml), with one line for the changelog. */
  backTo?: string | undefined;
  reason?: string | undefined;
  /** The longest the whole request waits, in ms. */
  deadline: number;
  actions: Actions;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  /** Progress, never the final line. */
  say: (line: string) => void;
};

/** What a request waits for: the run of `workflow` that brings `sha` to stable after `start`. */
type Aim = {
  workflow: string;
  inputs: Record<string, string>;
  sha: string;
  start: string;
  meets: (release: string) => boolean;
  /** Whether a run on main at `head` asks for the same. */
  same: (head: string) => boolean;
};
type Watch = {
  run?: Run | undefined;
  /** Whether this request started the run it follows. */
  mine: boolean;
  /** A run that passed: one this request started, or any in a dry run. */
  passed?: Run | undefined;
  /** Until when a dispatch is not repeated, so its run can be listed first. */
  listed: number;
  refused: number;
  done: Set<number>;
};

export const COMMAND = "node engine/tooling/release.ts request";
const POLL = { first: 10_000, factor: 1.5, max: 60_000 };
const RETRIES = 5;
/** How long a dispatch that gave no run id waits for its run to be listed before it asks again. */
const LISTED = 120_000;
const NETWORK = 120_000;

const quote = (text: string) => `'${text.replaceAll("'", `'\\''`)}'`;

/** The command that asks again with the same flags. */
function again(o: Pick<Request, "publish" | "fixed" | "backTo" | "reason">): string {
  const flags = [o.publish ? "--publish" : "", o.fixed === undefined ? "" : `--fixed ${o.fixed}`];
  if (o.backTo !== undefined)
    flags.push(`--back-to ${quote(o.backTo)} --reason ${quote(o.reason ?? "")}`);
  return [COMMAND, ...flags].filter((part) => part !== "").join(" ");
}

/** A workflow's own action (`gh workflow run …`) as the request that asks for the same. */
function asRequest(action: string): string {
  const run =
    /^gh workflow run release(?:-back)?\.yml --ref main -f publish=(true|false)(.*)$/u.exec(action);
  if (run === null) return action;
  const rest = (run[2] ?? "")
    .replaceAll(" -f fixed=", " --fixed ")
    .replaceAll(" -f back_to=", " --back-to ")
    .replaceAll(" -f reason=", " --reason ");
  return `${COMMAND}${run[1] === "true" ? " --publish" : ""}${rest}`;
}

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

async function at<T>(step: string, o: Request, run: () => T | Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof Failure) throw error;
    throw new Failure(step, message(error), again(o));
  }
}

/** A forge call, asked again when the forge is busy, as long as the deadline allows. */
async function call<T>(o: Request, end: number, step: string, run: () => T): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return run();
    } catch (error) {
      if (!(error instanceof Busy)) throw new Failure(step, message(error), again(o));
      const wait = error.wait ?? POLL.first * 2 ** (attempt - 1);
      if (attempt === RETRIES || o.now() + wait > end)
        throw new Failure(step, error.message, again(o));
      o.say(`${error.message}; asking again in ${Math.ceil(wait / 1000)} s`);
      await o.sleep(wait);
    }
  }
}

/** Fetches main, stable and the tags. Returns both tips; stable is "" before it exists. */
function fetchTips(o: Request, git: Git): { main: string; stable: string } {
  const heads = git(["ls-remote", o.remote, "refs/heads/main", "refs/heads/stable"], {
    timeout: NETWORK,
  });
  const tip = (ref: string) =>
    heads
      .split("\n")
      .find((line) => line.endsWith(`\t${ref}`))
      ?.split("\t")[0] ?? "";
  const [main, stable] = [tip("refs/heads/main"), tip("refs/heads/stable")];
  const specs = ["main", ...(stable === "" ? [] : ["stable"])].map(
    (name) => `+refs/heads/${name}:refs/remotes/${o.remote}/${name}`,
  );
  git(["fetch", "--quiet", o.remote, "+refs/tags/*:refs/tags/*", ...specs], { timeout: NETWORK });
  return { main, stable };
}

const tagAt = (git: Git, commit: string) =>
  git(["tag", "--points-at", commit, "--list", "v*", "--sort=-v:refname"]).split("\n")[0] ?? "";

/** What the request asks for, or its final line when stable already has it. */
function aimAt(o: Request): Aim | string {
  const git = gitAt(o.repo);
  const { main, stable } = fetchTips(o, git);
  if (stable === "" && o.publish) {
    const why =
      "the remote has no stable branch yet; the release bot creates it when it takes over (#842)";
    throw new Failure("plan", why, again({ ...o, publish: false }));
  }
  // Before stable exists, a dry run starts at the latest v* tag, as the workflow does.
  const [latest = ""] = git(["tag", "--list", "v*", "--sort=-v:refname"]).split("\n");
  const start = git([
    "rev-parse",
    "--verify",
    `${stable === "" ? latest : stable}^{commit}`,
  ]).trim();
  const publish = String(o.publish);
  if (o.backTo !== undefined) {
    const tag = git(["rev-parse", "--verify", `refs/tags/${o.backTo}^{commit}`]).trim();
    const cut = releaseCut(git, tag);
    if (cut === undefined)
      throw new Error(`${o.backTo} is not a release: its subject must name the cut`);
    const meets = (release: string) => releaseCut(git, release) === cut;
    if (meets(start)) return `included in ${tagAt(git, start)}`;
    const inputs = { back_to: o.backTo, reason: o.reason ?? "", publish };
    return { workflow: "release-back.yml", inputs, sha: cut, start, meets, same: () => true };
  }
  const plan = planRelease(o.repo, main, start);
  if (plan.kind !== "release")
    return plan.kind === "nothing" ? "nothing to release" : `included in v${plan.version}`;
  const meets = (release: string) => {
    const cut = releaseCut(git, release);
    return cut !== undefined && isAncestor(o.repo, main, cut);
  };
  const same = (head: string) => {
    try {
      return isAncestor(o.repo, main, head);
    } catch {
      return false;
    }
  };
  const inputs = { publish, ...(o.fixed === undefined ? {} : { fixed: o.fixed }) };
  return { workflow: "release.yml", inputs, sha: main, start, meets, same };
}

/** The tag of the newest release that stable gained since the request and that meets it. */
function reached(o: Request, aim: Aim): string | undefined {
  const git = gitAt(o.repo);
  const { stable } = fetchTips(o, git);
  if (stable === "") return undefined;
  const added = git(["rev-list", "--first-parent", stable, `^${aim.start}`]).split("\n");
  const release = added.find((commit) => commit !== "" && aim.meets(commit));
  return release === undefined ? undefined : tagAt(git, release);
}

/** The run's own final line, with its action as a request; or where to read why it failed. */
function failure(run: Run, log: string): Failure {
  const lines = log
    .split(/\r?\n/u)
    .map((line) => stripVTControlCharacters(line).replace(/^\uFEFF?\d{4}-\S+Z /u, ""));
  const final = /^failed at ([^:]+): (.*); action: (.+)$/u.exec(
    lines.findLast((line) => line.startsWith("failed at ")) ?? "",
  );
  if (final !== null) return new Failure(final[1] ?? "", final[2] ?? "", asRequest(final[3] ?? ""));
  const why = `run ${run.id} ended ${run.conclusion} without a final line`;
  return new Failure("run", why, `gh run view ${run.id} --log-failed`);
}

/** Follows a run that asks for the same, or starts one. A dispatch without a run id waits to be listed. */
async function follow(o: Request, end: number, aim: Aim, w: Watch): Promise<void> {
  const runs = await call(o, end, "dispatch", () => o.actions.runs(aim.workflow));
  w.run = runs.find(
    (run) => run.status !== "completed" && !w.done.has(run.id) && aim.same(run.head),
  );
  w.mine = false;
  if (w.run !== undefined) return o.say(`following run ${w.run.id}, which asks for the same`);
  if (o.now() < w.listed) return;
  try {
    const id = o.actions.dispatch(aim.workflow, aim.inputs);
    w.listed = id === undefined ? o.now() + LISTED : 0;
    if (id === undefined) return o.say(`started ${aim.workflow}; looking for its run`);
    Object.assign(w, { run: { id, status: "queued", conclusion: "", head: "" }, mine: true });
    o.say(`started run ${id} of ${aim.workflow}`);
  } catch (error) {
    if (!(error instanceof Busy) || ++w.refused === RETRIES)
      throw new Failure("dispatch", message(error), again(o));
    // The forge may have started the run anyway, so look for it before asking again.
    w.listed = o.now() + (error.wait ?? LISTED);
    o.say(`${error.message}; looking for the run before asking again`);
  }
}

/** Polls the followed run and drops it once it ends; a failed run ends the request with its own line. */
async function poll(o: Request, end: number, w: Watch): Promise<void> {
  const id = w.run?.id ?? 0;
  const run = await call(o, end, "wait", () => o.actions.run(id));
  w.run = run.status === "completed" ? undefined : run;
  if (w.run !== undefined) return;
  w.done.add(id);
  if (run.conclusion === "success" && (w.mine || !o.publish)) w.passed = run;
  else if (run.conclusion === "cancelled" || run.conclusion === "success")
    o.say(`run ${id} ended ${run.conclusion}`);
  else throw failure(run, await call(o, end, "wait", () => o.actions.logs(id)));
}

/** Starts the release or rollback and waits until stable has it, or the deadline passes. Returns the final line. */
export async function request(o: Request): Promise<string> {
  const end = o.now() + o.deadline;
  const aim = await at("plan", o, () => aimAt(o));
  if (typeof aim === "string") return aim;
  if (!o.publish)
    o.say(
      `dry run: ${aim.workflow} runs with publish=false, so stable does not move; pass --publish to release`,
    );
  const w: Watch = { mine: false, listed: 0, refused: 0, done: new Set() };
  const short = aim.sha.slice(0, 9);
  for (let pause = POLL.first; ; pause = Math.min(pause * POLL.factor, POLL.max)) {
    if (w.run === undefined) await follow(o, end, aim, w);
    if (w.run !== undefined) await poll(o, end, w);
    const tag = await at("wait", o, () => reached(o, aim));
    if (tag !== undefined) return `released ${tag} contains ${short}`;
    const { passed } = w;
    if (passed !== undefined && !o.publish)
      return `dry run: run ${passed.id} of ${aim.workflow} passed for ${passed.head.slice(0, 9)}`;
    if (passed !== undefined)
      throw new Failure(
        "wait",
        `run ${passed.id} passed, but stable does not have ${short}`,
        again(o),
      );
    const rest = end - o.now();
    if (rest <= 0) {
      const state =
        w.run === undefined ? "no run in progress" : `run ${w.run.id} is ${w.run.status}`;
      throw new Failure(
        "wait",
        `the ${o.deadline / 60_000} min deadline passed; ${state}`,
        again(o),
      );
    }
    await o.sleep(Math.min(pause, rest));
  }
}
