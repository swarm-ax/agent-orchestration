import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";

import { releaseFiles, TARGETS } from "../release-manifest.ts";
import { plan, prepare, publish, type Options } from "./publish.ts";
import {
  baseFiles,
  fragment,
  PINS,
  ROOT,
  scratch,
  type Files,
  type Scratch,
} from "./scratch-repo.process.test.ts";

export const GITHUB = "acme/widgets";
const SCRIPTS = "skills/agent-orchestration/scripts";
const PATH = process.env.PATH ?? "";

// The fake gh keeps each published release in $FAKE_GH/<tag>/ and refuses what gh refuses.
const FAKE_GH = `import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
const [command, sub, tag = "", ...rest] = process.argv.slice(2);
const flag = (name) => rest[rest.indexOf(name) + 1];
const fail = (text) => { process.stderr.write(text + "\\n"); process.exit(1); };
const dir = join(process.env.FAKE_GH, tag);
const LATEST = join(process.env.FAKE_GH, "..", "latest");
if (command !== "release" || flag("--repo") !== "${GITHUB}") fail("unexpected gh call");
if (sub === "view") {
  if (!existsSync(dir)) fail("release not found");
  const meta = join(dir, ".release.json");
  const { draft = false } = existsSync(meta) ? JSON.parse(readFileSync(meta, "utf8")) : {};
  process.stdout.write(JSON.stringify({ isDraft: draft }) + "\\n");
  process.exit(0);
}
if (sub === "download") {
  if (!existsSync(dir)) fail("release not found");
  mkdirSync(flag("--dir"), { recursive: true });
  for (const name of readdirSync(dir).filter((name) => name !== ".release.json"))
    copyFileSync(join(dir, name), join(flag("--dir"), name));
  process.exit(0);
}
if (sub === "edit" && rest[0] === "--latest") {
  if (!existsSync(dir)) fail("release not found");
  if (existsSync(LATEST + "-fails")) fail("HTTP 502: Bad Gateway");
  writeFileSync(LATEST, tag);
  process.exit(0);
}
if (sub !== "create" || !rest.includes("--verify-tag")) fail("unexpected gh call");
if (existsSync(dir)) fail("a release with the same tag name already exists: " + tag);
try {
  execFileSync("git", ["-C", process.env.FAKE_REMOTE, "rev-parse", "-q", "--verify", "refs/tags/" + tag]);
} catch { fail("tag " + tag + " does not exist in the remote"); }
mkdirSync(dir);
const assets = rest.slice(0, rest.findIndex((arg) => arg.startsWith("--")));
// gh creates a release with assets as a draft, uploads them, and publishes it last.
if (assets.length > 0 && existsSync(join(process.env.FAKE_GH, "..", "upload-dies"))) {
  copyFileSync(assets[0], join(dir, basename(assets[0])));
  writeFileSync(join(dir, ".release.json"), JSON.stringify({ draft: true }));
  fail("upload interrupted");
}
for (const asset of assets) copyFileSync(asset, join(dir, basename(asset)));
const latest = rest.find((arg) => arg.startsWith("--latest="));
writeFileSync(join(dir, ".release.json"), JSON.stringify({ latest, notes: flag("--notes") }));
if (latest === "--latest=true") writeFileSync(LATEST, tag);
`;

const VALIDATOR = `#!/bin/sh
[ -z "$GH_TOKEN" ] || { echo "the validator got a token" >&2; exit 1; }
[ "$1" = validate ] && grep -qx 'name: agent-orchestration' "$2/SKILL.md" && exit 0
echo "invalid skill: $2" >&2
exit 1
`;

/** A fake engine: each target is a script that prints `report` for --self-check. */
export function fakeEngine(version: string, tree: string, out: string, report?: string): string {
  mkdirSync(out, { recursive: true });
  const binaries = new Map(
    TARGETS.map((target) => [target, join(out, `agent-orchestration-${target}`)]),
  );
  const json = report ?? JSON.stringify({ schema: 1, engine_version: version, source_tree: tree });
  for (const path of binaries.values())
    writeFileSync(path, `#!/bin/sh\nprintf '%s\\n' "${json.replaceAll('"', '\\"')}"\n`, {
      mode: 0o755,
    });
  const baseUrl = `https://github.com/${GITHUB}/releases/download/engine-v${version}`;
  const { manifest, pins } = releaseFiles({ version, sourceTree: tree, baseUrl, binaries });
  writeFileSync(join(out, "manifest.json"), manifest);
  writeFileSync(join(out, "engine.txt"), pins);
  return pins;
}

export type Run = { options: Options; lines: string[] };
export type World = Scratch & {
  gh: string;
  P: string;
  S0: string;
  C1: string;
  C2: string;
  run: (cut: string, extra?: Partial<Options>) => Run;
  next: (parent: string, files: Files) => string;
  tip: (ref: string) => string;
  refs: () => string;
  releases: () => string[];
  release: (tag: string) => { latest: string; notes: string; assets: string[] };
  latest: () => string;
  published: () => string[];
};

export const short = (sha: string): string => sha.slice(0, 9);

/** The workflow's first two steps: plan, then build and check. */
export async function ready({ options }: Run): Promise<void> {
  await plan(options);
  await prepare(options);
}

export async function release(run: Run): Promise<string> {
  await ready(run);
  return publish(run.options);
}

/**
 * A bare remote with main P → S0 → C1 → C2. S0 is release v1.0.0 of cut P (also the stable tip), with its
 * engine release published. C1 adds a minor fragment and C2 a patch fragment.
 */
export function world(t: TestContext): World {
  const s = scratch(t);
  const root = mkdtempSync(join(tmpdir(), "ao-release-world-"));
  t.after(() => execFileSync("rm", ["-rf", root]));
  const [bin, gh] = [join(root, "bin"), join(root, "gh")];
  mkdirSync(bin);
  mkdirSync(gh);
  writeFileSync(join(bin, "fake-gh.mjs"), FAKE_GH);
  writeFileSync(
    join(bin, "gh"),
    `#!/bin/sh\nexec "${process.execPath}" "${bin}/fake-gh.mjs" "$@"\n`,
    {
      mode: 0o755,
    },
  );
  writeFileSync(join(bin, "agentskills"), VALIDATOR, { mode: 0o755 });
  Object.assign(process.env, {
    PATH: `${bin}:${PATH}`,
    FAKE_GH: gh,
    FAKE_REMOTE: s.repo,
    GH_TOKEN: "a token only gh may read",
  });
  const engine = join(gh, "engine-v1.0.0");
  const pins = fakeEngine("1.0.0", "a".repeat(40), engine);
  const launcher = Object.fromEntries(
    ["orch", "orch-launcher.sh"].map((name) => [
      `${SCRIPTS}/${name}`,
      readFileSync(join(ROOT, SCRIPTS, name), "utf8"),
    ]),
  );
  const base = {
    ...baseFiles("1.0.0", "# Orchestrator changelog\n\n## 1.0.0\n\n- First.\n"),
    ...launcher,
  };
  base[PINS] = pins;
  const P = s.commit({ ...base, "changes/first.md": fragment("patch", "- First.") });
  const S0 = s.commit(base, [P], `Release v1.0.0 (cut ${P})\n`);
  const one = { ...base, "changes/feature.md": fragment("minor", "- Add a feature.") };
  const C1 = s.commit(one, [S0]);
  const two = { ...one, "changes/fix.md": fragment("patch", "- Fix it.") };
  const C2 = s.commit(two, [C1]);
  for (const ref of [
    "refs/heads/main",
    "refs/heads/stable",
    "refs/tags/v1.0.0",
    "refs/tags/engine-v1.0.0",
  ])
    s.git("update-ref", ref, ref === "refs/heads/main" ? C2 : S0);
  mkdirSync(join(gh, "v1.0.0"));
  writeFileSync(join(root, "latest"), "v1.0.0");
  const latest = () => readFileSync(join(root, "latest"), "utf8");
  const tip = (ref: string) => {
    try {
      return s.git("rev-parse", "-q", "--verify", `${ref}^{commit}`);
    } catch {
      return "";
    }
  };
  const releaseOf = (tag: string) => ({
    ...(JSON.parse(readFileSync(join(gh, tag, ".release.json"), "utf8")) as {
      latest: string;
      notes: string;
    }),
    assets: readdirSync(join(gh, tag))
      .filter((name) => name !== ".release.json")
      .sort(),
  });
  // The versions on stable's first-parent chain above S0, each marked when its tags or releases are missing.
  const published = () => {
    const versions: string[] = [];
    for (
      let commit = tip("refs/heads/stable");
      commit !== S0 && commit !== "";
      commit = tip(`${commit}^1`)
    ) {
      const version =
        /^Release v(\S+) \(cut /u.exec(s.git("show", "-s", "--format=%s", commit))?.[1] ?? "?";
      const pinned = s.show(commit, PINS).split(" ")[0] ?? "";
      const complete =
        tip(`refs/tags/v${version}`) === commit &&
        existsSync(join(gh, `v${version}`)) &&
        existsSync(join(gh, `engine-v${pinned}`)) &&
        (pinned !== version || tip(`refs/tags/engine-v${version}`) === commit);
      versions.push(complete ? version : `${version} (incomplete)`);
    }
    return versions;
  };
  let runs = 0;
  const run = (cut: string, extra: Partial<Options> = {}): Run => {
    const dir = join(root, `run-${++runs}`);
    const repo = join(dir, "work");
    execFileSync("git", ["clone", "-q", "--no-checkout", s.repo, repo], {
      stdio: "pipe",
    });
    execFileSync("git", ["-C", repo, "update-ref", "--no-deref", "HEAD", cut]);
    const lines: string[] = [];
    const options: Options = {
      repo,
      remote: "origin",
      state: join(dir, "state"),
      github: GITHUB,
      publish: true,
      build: (version, tree, out) => void fakeEngine(version, tree, out),
      say: (line) => void lines.push(line),
      ...extra,
    };
    return { options, lines };
  };
  return {
    ...s,
    gh,
    P,
    S0,
    C1,
    C2,
    run,
    next: (parent, files) => s.commit({ ...two, ...files }, [parent]),
    tip,
    refs: () => s.git("for-each-ref", "--format=%(refname) %(objectname)"),
    releases: () => [...readdirSync(gh).sort(), `latest ${latest()}`],
    release: releaseOf,
    latest,
    published,
  };
}
