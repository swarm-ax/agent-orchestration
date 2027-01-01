import { appendFileSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";

import { planBack, rolledBack } from "./back.ts";
import { buildEngine, checkRelease } from "./check.ts";
import { releaseCommit } from "./commit.ts";
import { githubForge, type Forge } from "./forge.ts";
import { gitAt, isAncestor, type Git } from "./git.ts";
import { planRelease, type Plan, type Release } from "./plan.ts";

const LOG = "skills/agent-orchestration/references/changelog.md";
const USAGE =
  "usage: publish.ts plan|prepare|publish|back --state <dir> [--publish] [--fixed <sha>] [--back-to vX.Y.Z --reason <line>]";

export type Options = {
  repo: string;
  remote: string;
  /** The directory that plan, prepare and publish share: release.json and engine-v<version>/. */
  state: string;
  /** owner/name on GitHub. */
  github: string;
  /** Without it nothing is pushed or published, and each step prints as "would …". */
  publish: boolean;
  /** After a rollback: a later commit of main, in this cut, that fixes the rolled-back release. */
  fixed?: string | undefined;
  /** For `back`: the release tag to return to, and one line for the changelog. */
  backTo?: string | undefined;
  reason?: string | undefined;
  /** Where prepare writes `assets=<dir>` for the attestation step ($GITHUB_OUTPUT). */
  output?: string | undefined;
  validate?: string[];
  build?: (version: string, tree: string, out: string) => void;
  say?: (line: string) => void;
  after?: (step: string) => void | Promise<void>;
};
/** A half release on the stable tip, which publish finishes first, and the steps it need not repeat. */
type Finish = { commit: string; version: string; done: string[] };
type State = Pick<Release, "version" | "cut" | "stable"> & {
  kind: Plan["kind"];
  finish?: Finish | undefined;
  release?: Release | undefined;
  commit?: string;
  tree?: string;
};
type Step = { name: string; text: string; run: () => void };

export class Failure extends Error {
  readonly step: string;
  readonly action: string | undefined;
  constructor(step: string, message: string, action?: string) {
    super(message);
    this.step = step;
    this.action = action;
  }
}

async function at<T>(step: string, run: () => T | Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof Failure) throw error;
    throw new Failure(step, error instanceof Error ? error.message : String(error));
  }
}

const quote = (text: string) => `'${text.replaceAll("'", `'\\''`)}'`;

function rerun(o: Options, fixed = o.fixed): string {
  if (o.backTo !== undefined) {
    const inputs = `-f back_to=${quote(o.backTo)} -f reason=${quote(o.reason ?? "")}`;
    return `gh workflow run release-back.yml --ref main -f publish=${o.publish} ${inputs}`;
  }
  const command = `gh workflow run release.yml --ref main -f publish=${o.publish}`;
  return fixed === undefined ? command : `${command} -f fixed=${fixed}`;
}

/** Fetches every tag and returns the stable tip; before stable exists, a dry run starts at the latest v*. */
function stableTip(git: Git, o: Options): string {
  const [tip = ""] = git(["ls-remote", o.remote, "refs/heads/stable"]).split("\t");
  const stable = tip === "" ? [] : [`+refs/heads/stable:refs/remotes/${o.remote}/stable`];
  git(["fetch", "--quiet", o.remote, "+refs/tags/*:refs/tags/*", ...stable]);
  if (tip !== "") return tip;
  if (o.publish) {
    const why =
      "the remote has no stable branch yet; the release bot creates it when it takes over (#842)";
    throw new Failure("plan", why, rerun({ ...o, publish: false }));
  }
  const [latest = ""] = git(["tag", "--list", "v*", "--sort=-v:refname"]).split("\n");
  return git(["rev-parse", "--verify", `${latest}^{commit}`]).trim();
}

const tagged = (git: Git, tag: string) =>
  git(["tag", "--list", tag]) === "" ? "" : git(["rev-parse", `${tag}^{commit}`]).trim();

/** The newest release whose engine release a stopped run published on the stable tip, if any. */
function halfRelease(git: Git, forge: Forge, stable: string): Finish | undefined {
  const tags = git(["tag", "--list", "engine-v*", "--no-merged", stable, "--sort=-v:refname"]);
  for (const tag of tags.split("\n").filter((line) => line !== "")) {
    const [version, commit] = [tag.slice("engine-v".length), tagged(git, tag)];
    const [subject = "", parents = ""] = git(["show", "-s", "--format=%s%n%P", commit]).split("\n");
    const [first, cut] = parents.split(" ");
    const skill = tagged(git, `v${version}`);
    const own = first === stable && subject === `Release v${version} (cut ${cut})`;
    if (!own || (skill !== "" && skill !== commit) || !forge.released(tag)) continue;
    // Pushing a tag again is harmless, publishing a release again is refused.
    return { commit, version, done: forge.released(`v${version}`) ? ["release"] : [] };
  }
  return undefined;
}

/** After a rollback, a release needs `fixed`: a commit of main after the rolled-back cut, in its cut. */
function guard(o: Options, git: Git, cut: string, stable: string): void {
  const bad = rolledBack(o.repo, stable);
  if (bad === undefined) return;
  const fixed =
    o.fixed === undefined ? "" : git(["rev-parse", "--verify", `${o.fixed}^{commit}`]).trim();
  const later = fixed !== "" && fixed !== bad && isAncestor(o.repo, bad, fixed);
  if (later && isAncestor(o.repo, fixed, cut)) return;
  const why = `stable went back from the release of ${bad}; name a later commit of main in this cut that fixes it`;
  throw new Failure("plan", why, rerun(o, "<sha>"));
}

/** Marks `tag` latest once stable has it, so a run refused at stable never marks its release latest. */
function latestStep(o: Options, tag: string): Step {
  const action = `gh release edit ${tag} --latest --repo ${o.github}`;
  const run = () => {
    try {
      githubForge(o.github).latest(tag);
    } catch (error) {
      throw new Failure("latest", error instanceof Error ? error.message : String(error), action);
    }
  };
  return { name: "latest", text: `mark release ${tag} latest`, run };
}

/** The public steps, in order. Users see nothing before `stable` moves, and it moves only by fast-forward. */
function releaseSteps(
  o: Options,
  version: string,
  commit: string,
  engine?: { tree: string; assets: string[] },
): Step[] {
  const git = gitAt(o.repo);
  const forge = githubForge(o.github);
  const push = (name: string, ref: string): Step => ({
    name,
    text: `push ${commit}:${ref}`,
    run: () => void git(["push", "--quiet", o.remote, `${commit}:${ref}`]),
  });
  const release = (name: string, tag: string, notes: string, files: string[] = []): Step => ({
    name,
    text: `publish release ${tag}${files.length > 0 ? ` with ${files.length} assets` : ""}`,
    run: () => forge.publish(tag, notes, files),
  });
  const binaries = `Native engine binaries of source_tree ${engine?.tree}. Verify one with: gh attestation verify <file> --repo ${o.github}`;
  const section = git(["show", `${commit}:${LOG}`]).split(`\n## ${version}\n`)[1] ?? "";
  const built =
    engine === undefined
      ? []
      : [
          push("engine-tag", `refs/tags/engine-v${version}`),
          release("engine-release", `engine-v${version}`, binaries, engine.assets),
        ];
  return [
    ...built,
    push("tag", `refs/tags/v${version}`),
    release("release", `v${version}`, (section.split("\n## ")[0] ?? "").trim()),
    push("stable", "refs/heads/stable"),
    latestStep(o, `v${version}`),
    {
      name: "npm",
      text: `dispatch npm-publish.yml for v${version}: a stub until it takes a release (#842)`,
      run: () => {},
    },
  ];
}

async function perform(o: Options, steps: Step[]): Promise<void> {
  for (const step of steps) {
    (o.say ?? console.log)(o.publish ? step.text : `would ${step.text}`);
    if (o.publish) await at(step.name, step.run);
    await o.after?.(step.name);
  }
}

function outcome(o: Options, kind: Plan["kind"], version: string, cut: string): string {
  const text = {
    release: `released v${version} contains ${cut.slice(0, 9)}`,
    included: `included in v${version}`,
    nothing: "nothing to release",
  }[kind];
  return o.publish ? text : `dry run: ${text}`;
}

/** Plans HEAD on the stable tip, or on a half release there. Reads GitHub's releases, writes nothing public. */
export async function plan(o: Options): Promise<void> {
  const git = gitAt(o.repo);
  const say = o.say ?? console.log;
  const state = await at("plan", (): State => {
    const stable = stableTip(git, o);
    const finish = halfRelease(git, githubForge(o.github), stable);
    const cut = git(["rev-parse", "--verify", "HEAD^{commit}"]).trim();
    const planned = planRelease(o.repo, cut, finish?.commit ?? stable);
    if (planned.kind === "release") guard(o, git, cut, finish?.commit ?? stable);
    const release = planned.kind === "release" ? planned : undefined;
    return { kind: planned.kind, version: planned.version, cut, stable, finish, release };
  });
  if (state.finish !== undefined)
    say(`finish first: the half release v${state.finish.version} ${state.finish.commit}`);
  say(`plan: ${state.kind} v${state.version} for ${state.cut} on ${state.stable}`);
  mkdirSync(o.state, { recursive: true });
  writeFileSync(join(o.state, "release.json"), JSON.stringify(state));
}

/** Builds the engine of the planned release and checks its release commit. Needs no token. */
export async function prepare(o: Options): Promise<void> {
  const git = gitAt(o.repo);
  const say = o.say ?? console.log;
  const file = join(o.state, "release.json");
  const state = JSON.parse(readFileSync(file, "utf8")) as State;
  const { release } = state;
  if (release !== undefined) {
    const tree = git(["rev-parse", `${state.cut}^{tree}`]).trim();
    const assets = join(o.state, `engine-v${release.version}`);
    const server = process.env.GITHUB_SERVER_URL ?? "https://github.com";
    const url = `${server}/${o.github}/releases/download/engine-v${release.version}`;
    const build = o.build ?? ((...args) => buildEngine(o.repo, url, ...args));
    await at("build", () => build(release.version, tree, assets));
    const pins = readFileSync(join(assets, "engine.txt"), "utf8");
    const commit = await at("commit", () => releaseCommit(o.repo, release, pins));
    say(`release commit: ${commit}`);
    const expect = { version: release.version, tree };
    await at("check", () => checkRelease(o.repo, commit, o.state, expect, o.validate, say));
    say(
      `check: the skill of ${commit} is valid and runs engine ${release.version} from a local mirror`,
    );
    Object.assign(state, { commit, tree });
    if (o.output !== undefined) appendFileSync(o.output, `assets=${assets}\n`);
  }
  writeFileSync(file, JSON.stringify(state));
}

/** Finishes a half release, then publishes what prepare checked, unless stable moved since the plan. */
export async function publish(o: Options): Promise<string> {
  const git = gitAt(o.repo);
  const state = JSON.parse(readFileSync(join(o.state, "release.json"), "utf8")) as State;
  await at("base", () => {
    const now = stableTip(git, o);
    if (now !== state.stable)
      throw new Error(`stable moved from ${state.stable} to ${now} since the plan; ask again`);
  });
  const { kind, version, cut, finish } = state;
  const steps =
    finish === undefined
      ? []
      : releaseSteps(o, finish.version, finish.commit)
          .filter((step) => !finish.done.includes(step.name))
          .map((step) => ({ ...step, name: `finish ${step.name}` }));
  if (kind === "release") {
    const dir = join(o.state, `engine-v${version}`);
    const assets = readdirSync(dir)
      .sort()
      .map((name) => join(dir, name));
    steps.push(...releaseSteps(o, version, state.commit ?? "", { tree: state.tree ?? "", assets }));
  } else if (finish === undefined) {
    // A run stopped after moving stable left its release unmarked; marking it again is harmless.
    const [tag = ""] = git(["tag", "--points-at", state.stable, "--list", "v*"]).split("\n");
    if (tag !== "") steps.push(latestStep(o, tag));
  }
  await perform(o, steps);
  return outcome(o, kind, version, cut);
}

/**
 * A rollback to `backTo`: a new number with that release's tree and pins. It never finishes a half release.
 * When another release takes stable or the number first, it plans again on the new tip.
 */
export async function back(o: Options): Promise<string> {
  const git = gitAt(o.repo);
  const say = o.say ?? console.log;
  for (let attempt = 1; ; attempt++) {
    const { stable, planned } = await at("plan", () => {
      const tip = stableTip(git, o);
      return { stable: tip, planned: planBack(o.repo, o.backTo ?? "", tip, o.reason ?? "") };
    });
    const { release, pins, from } = planned;
    say(`plan: rollback v${release.version} to ${o.backTo} on ${stable}`);
    const commit = await at("commit", () => releaseCommit(o.repo, release, pins, from));
    say(`release commit: ${commit}`);
    const engine = `engine-v${from.version}`;
    await at("check", async () => {
      if (attempt === 1) githubForge(o.github).download(engine, join(o.state, engine));
      await checkRelease(o.repo, commit, o.state, { version: from.version }, o.validate, say);
    });
    try {
      if (stableTip(git, o) !== stable) throw new Failure("base", "stable moved since the plan");
      await perform(o, releaseSteps(o, release.version, commit));
      return outcome(o, "release", release.version, release.cut);
    } catch (error) {
      if (!(error instanceof Failure) || attempt === 3) throw error;
      const now = stableTip(git, o);
      const moved = now !== stable && now !== commit;
      const taken = tagged(git, `v${release.version}`);
      if (!moved && (taken === "" || taken === commit)) throw error;
      say(`another release took stable or v${release.version}; planning again on the new tip`);
    }
  }
}

async function main(argv: string[]): Promise<number> {
  const options = {
    state: { type: "string", default: "release-state" },
    publish: { type: "boolean", default: false },
    fixed: { type: "string" },
    "back-to": { type: "string" },
    reason: { type: "string" },
  } as const;
  const { positionals, values } = parseArgs({ args: argv, allowPositionals: true, options });
  const o: Options = {
    repo: process.cwd(),
    remote: "origin",
    state: resolve(values.state),
    github: process.env.GITHUB_REPOSITORY ?? "",
    publish: values.publish,
    fixed: values.fixed,
    backTo: values["back-to"],
    reason: values.reason,
    output: process.env.GITHUB_OUTPUT,
  };
  const commands: Record<string, () => Promise<unknown>> = {
    plan: () => plan(o),
    prepare: () => prepare(o),
    publish: async () => console.log(await publish(o)),
    back: async () => console.log(await back(o)),
  };
  try {
    const run = commands[positionals[0] ?? ""];
    if (run === undefined) throw new Error(USAGE);
    await run();
    return 0;
  } catch (error) {
    if (!(error instanceof Failure)) throw error;
    const cause = error.message.replaceAll(/\s*\n\s*/gu, " ");
    console.log(`failed at ${error.step}: ${cause}; action: ${error.action ?? rerun(o)}`);
    return 1;
  }
}

if (import.meta.main) process.exitCode = await main(process.argv.slice(2));
