import { appendFileSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";

import { buildEngine, checkRelease } from "./check.ts";
import { releaseCommit } from "./commit.ts";
import { githubForge } from "./forge.ts";
import { gitAt, type Git } from "./git.ts";
import { planRelease, type Release } from "./plan.ts";

const LOG = "skills/agent-orchestration/references/changelog.md";

export type Options = {
  repo: string;
  remote: string;
  /** The directory that prepare fills and publish reads: release.json and engine-v<version>/. */
  state: string;
  /** owner/name on GitHub. */
  github: string;
  /** Without it nothing is pushed or published, and each step prints as "would …". */
  publish: boolean;
  /** Where prepare writes `assets=<dir>` for the attestation step ($GITHUB_OUTPUT). */
  output?: string | undefined;
  validate?: string[];
  build?: (version: string, tree: string, out: string) => void;
  say?: (line: string) => void;
  after?: (step: string) => void | Promise<void>;
};
type State = Pick<Release, "version" | "cut" | "stable"> & {
  kind: "release" | "included" | "nothing";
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

const rerun = (o: Options) => `gh workflow run release.yml --ref main -f publish=${o.publish}`;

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

/** The public steps, in order. Users see nothing before `stable` moves, and it moves only by fast-forward. */
function releaseSteps(o: Options, state: State, assets: string[]): Step[] {
  const git = gitAt(o.repo);
  const forge = githubForge(o.github);
  const { version, commit = "" } = state;
  const push = (name: string, ref: string): Step => ({
    name,
    text: `push ${commit}:${ref}`,
    run: () => void git(["push", "--quiet", o.remote, `${commit}:${ref}`]),
  });
  const release = (name: string, tag: string, notes: string, files: string[] = []): Step => ({
    name,
    text: `publish release ${tag}${files.length > 0 ? ` with ${files.length} assets` : ""}`,
    run: () => forge.publish(tag, notes, files, files.length === 0),
  });
  const binaries = `Native engine binaries of source_tree ${state.tree}. Verify one with: gh attestation verify <file> --repo ${o.github}`;
  const section = git(["show", `${commit}:${LOG}`]).split(`\n## ${version}\n`)[1] ?? "";
  return [
    push("engine-tag", `refs/tags/engine-v${version}`),
    release("engine-release", `engine-v${version}`, binaries, assets),
    push("tag", `refs/tags/v${version}`),
    release("release", `v${version}`, (section.split("\n## ")[0] ?? "").trim()),
    push("stable", "refs/heads/stable"),
    {
      name: "npm",
      text: `dispatch npm-publish.yml for v${version}: a stub until it takes a release (#842)`,
      run: () => {},
    },
  ];
}

/** Plans the release of HEAD on stable, builds the engine and checks the release commit. Nothing is public. */
export async function prepare(o: Options): Promise<void> {
  const git = gitAt(o.repo);
  const say = o.say ?? console.log;
  const { plan, state } = await at("plan", () => {
    const stable = stableTip(git, o);
    const cut = git(["rev-parse", "--verify", "HEAD^{commit}"]).trim();
    const planned = planRelease(o.repo, cut, stable);
    return { plan: planned, state: { kind: planned.kind, version: planned.version, cut, stable } };
  });
  say(`plan: ${plan.kind} v${plan.version} for ${state.cut} on ${state.stable}`);
  mkdirSync(o.state, { recursive: true });
  if (plan.kind === "release") {
    const release: Release = plan;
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
    await at("check", () => checkRelease(o.repo, commit, o.state, expect, o.validate));
    say(
      `check: the skill of ${commit} is valid and runs engine ${release.version} from a local mirror`,
    );
    Object.assign(state, { commit, tree });
    if (o.output !== undefined) appendFileSync(o.output, `assets=${assets}\n`);
  }
  writeFileSync(join(o.state, "release.json"), JSON.stringify(state));
}

/** Publishes what prepare checked, unless stable moved since the plan. Returns the final line. */
export async function publish(o: Options): Promise<string> {
  const git = gitAt(o.repo);
  const state = JSON.parse(readFileSync(join(o.state, "release.json"), "utf8")) as State;
  await at("base", () => {
    const now = stableTip(git, o);
    if (now !== state.stable)
      throw new Error(`stable moved from ${state.stable} to ${now} since the plan; ask again`);
  });
  const { kind, version, cut } = state;
  if (kind === "release") {
    const dir = join(o.state, `engine-v${version}`);
    const assets = readdirSync(dir)
      .sort()
      .map((name) => join(dir, name));
    for (const step of releaseSteps(o, state, assets)) {
      (o.say ?? console.log)(o.publish ? step.text : `would ${step.text}`);
      if (o.publish) await at(step.name, step.run);
      await o.after?.(step.name);
    }
  }
  const outcome = {
    release: `released v${version} contains ${cut.slice(0, 9)}`,
    included: `included in v${version}`,
    nothing: "nothing to release",
  }[kind];
  return o.publish ? outcome : `dry run: ${outcome}`;
}

async function main(argv: string[]): Promise<number> {
  const options = {
    state: { type: "string", default: "release-state" },
    publish: { type: "boolean", default: false },
  } as const;
  const { positionals, values } = parseArgs({ args: argv, allowPositionals: true, options });
  const o: Options = {
    repo: process.cwd(),
    remote: "origin",
    state: resolve(values.state),
    github: process.env.GITHUB_REPOSITORY ?? "",
    publish: values.publish,
    output: process.env.GITHUB_OUTPUT,
  };
  try {
    if (positionals[0] === "prepare") await prepare(o);
    else if (positionals[0] === "publish") console.log(await publish(o));
    else throw new Error("usage: publish.ts prepare|publish --state <dir> [--publish]");
    return 0;
  } catch (error) {
    if (!(error instanceof Failure)) throw error;
    const cause = error.message.replaceAll(/\s*\n\s*/gu, " ");
    console.log(`failed at ${error.step}: ${cause}; action: ${error.action ?? rerun(o)}`);
    return 1;
  }
}

if (import.meta.main) process.exitCode = await main(process.argv.slice(2));
