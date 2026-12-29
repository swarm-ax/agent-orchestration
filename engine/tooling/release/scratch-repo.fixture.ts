import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";

export const SKILL = "skills/agent-orchestration/SKILL.md";
export const PLUGIN = ".claude-plugin/plugin.json";
export const LOG = "skills/agent-orchestration/references/changelog.md";
export const ARCHIVE = "skills/agent-orchestration/references/changelog-archive-";
export const PINS = "skills/agent-orchestration/scripts/engine.txt";
export const WEIGHTS = "tools/suite-weights.json";
export const VERSIONS = "tools/versions.json";
export const LIMITS = "tools/lint-limits.json";
export const ROOT = realpathSync(new URL("../../..", import.meta.url).pathname);
export const FIXTURE = new URL("./fixtures/0.144.3/", import.meta.url).pathname;
export const TARGETS = ["linux-x64-gnu", "linux-arm64-gnu", "darwin-arm64"];

export type Entry = string | { mode: string; text: string };
export type Files = Record<string, Entry>;
export type Scratch = {
  repo: string;
  git: (...args: string[]) => string;
  show: (commit: string, path: string) => string;
  commit: (files: Files, parents?: string[], message?: string) => string;
  tag: (name: string, commit: string) => void;
};

process.env.GIT_CONFIG_NOSYSTEM = "1";
process.env.GIT_CONFIG_GLOBAL = "/dev/null";

const committer = "Release Fixture <fixture@example.invalid>";

export function fixture(name: string): string {
  return readFileSync(join(FIXTURE, name), "utf8");
}

export function fixtureFragments(): Files {
  const files: Files = {};
  for (const name of readdirSync(join(FIXTURE, "changes")).sort())
    files[`changes/${name.replace(/\.txt$/u, ".md")}`] = fixture(`changes/${name}`);
  return files;
}

export function skillHead(version: string): string {
  return `---\nname: agent-orchestration\nmetadata:\n  version: "${version}"\n---\n`;
}

export function pluginJson(version: string): string {
  return `{\n  "name": "agent-orchestration",\n  "version": "${version}"\n}\n`;
}

export function pinsFor(version: string, targets = TARGETS, digit = "a"): string {
  return targets.map((target) => `${version} ${target} ${digit.repeat(64)}\n`).join("");
}

export function fragment(bump: string, ...bullets: string[]): string {
  return `---\nbump: ${bump}\n---\n${bullets.map((line) => `${line}\n`).join("")}`;
}

export function baseFiles(version: string, changelog: string, limit = 400): Files {
  return {
    [SKILL]: skillHead(version),
    [PLUGIN]: pluginJson(version),
    [LOG]: changelog,
    [PINS]: pinsFor(version),
    [WEIGHTS]: '{"a": 1}\n',
    [VERSIONS]: fixture("versions.txt"),
    [LIMITS]: JSON.stringify({ limits: { "*.py": 800, "skills/*/references/*.md": limit } }),
    ".github/workflows/ci.yml": "on: push\n",
    "README.md": "readme\n",
  };
}

function data(text: string): string {
  return `data ${Buffer.byteLength(text, "utf8")}\n${text}\n`;
}

export function scratch(t: TestContext, bare = true): Scratch {
  const repo = realpathSync(mkdtempSync(join(tmpdir(), "ao-release-")));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  const git = (...args: string[]) =>
    execFileSync("git", ["-C", repo, ...args], { encoding: "utf8", stdio: "pipe" }).trim();
  git("init", "-q", ...(bare ? ["--bare"] : []), "-b", "main");
  let clock = 1_766_000_000;
  const commit = (files: Files, parents: string[] = [], message = "change\n") => {
    clock += 60;
    const [first, ...merges] = parents;
    const stream = [
      "reset refs/scratch/build\ncommit refs/scratch/build\n",
      `committer ${committer} ${clock} +0100\n`,
      data(message),
      first === undefined ? "" : `from ${first}\n`,
      ...merges.map((parent) => `merge ${parent}\n`),
      "deleteall\n",
      ...Object.entries(files).map(([path, entry]) => {
        const { mode, text } = typeof entry === "string" ? { mode: "100644", text: entry } : entry;
        return `M ${mode} inline ${path}\n${data(text)}`;
      }),
    ].join("");
    execFileSync("git", ["-C", repo, "fast-import", "--quiet"], { input: stream, stdio: "pipe" });
    const sha = git("rev-parse", "refs/scratch/build");
    git("update-ref", "-d", "refs/scratch/build");
    return sha;
  };
  const tag = (name: string, sha: string) => {
    git("update-ref", `refs/tags/${name}`, sha);
  };
  const show = (revision: string, path: string) =>
    execFileSync("git", ["-C", repo, "show", `${revision}:${path}`], {
      encoding: "utf8",
      stdio: "pipe",
    });
  return { repo, git, show, commit, tag };
}

export function legacyRelease(version: string, cut: string): string {
  return `Release v${version} (cut ${cut}) (#1745)\n\nRelease-Cut: ${cut}\nWeights-Run: 1\n`;
}

export function release0144(t: TestContext): {
  s: Scratch;
  prev: string;
  stable: string;
  cut: string;
} {
  const s = scratch(t);
  const before: Files = {
    ...baseFiles("0.144.2", fixture("changelog.txt")),
    [SKILL]: fixture("skill-head.txt"),
    [PLUGIN]: fixture("plugin.txt"),
    [PINS]: fixture("engine.txt"),
  };
  const old = { "changes/engine-0.144.1.md": fragment("patch", "- Pin the engine 0.144.1.") };
  const prev = s.commit({ ...before, ...old }, [], "Cut of 0.144.2\n");
  const stable = s.commit(before, [prev], legacyRelease("0.144.2", prev));
  const cut = s.commit({ ...before, ...fixtureFragments(), [WEIGHTS]: '{"a": 2}\n' }, [stable]);
  s.tag("v0.144.2", stable);
  s.tag("engine-v0.144.2", stable);
  return { s, prev, stable, cut };
}

export function treeFiles(s: Scratch, commit: string, ...paths: string[]): string[] {
  return s
    .git("ls-tree", "-r", "--name-only", commit, "--", ...paths)
    .split("\n")
    .filter((line) => line !== "");
}
