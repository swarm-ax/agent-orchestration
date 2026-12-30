import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { lstatSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";

// Provisional until swarm-ax/swarmready#304 (nested configs) and swarm-ax/swarmready#305 (type options).
const root = execFileSync("git", ["rev-parse", "--show-toplevel"], { encoding: "utf8" }).trim();
const files = execFileSync(
  "git",
  [
    "-C",
    root,
    "ls-files",
    "-z",
    "--cached",
    "--others",
    "--exclude-standard",
    "--",
    "engine/",
    ".swarmready/oxlint-nested/",
  ],
  { encoding: "utf8" },
)
  .split("\0")
  .filter(Boolean);

function readRegular(file: string): Buffer {
  const path = join(root, file);
  if (!lstatSync(path).isFile()) throw new Error(`${file}: use a regular file.`);
  return readFileSync(path);
}

const config = JSON.parse(readRegular("engine/.oxlintrc.json").toString()) as {
  options?: { typeAware?: boolean; typeCheck?: boolean };
  ignorePatterns?: unknown;
};
for (const option of ["typeAware", "typeCheck"] as const) {
  if (config.options?.[option] !== true)
    throw new Error(`engine/.oxlintrc.json: set options.${option} to true.`);
}

// Oxlint does not type-check a file it skips, so nothing may hide a tracked source file from it.
if (JSON.stringify(config.ignorePatterns) !== '["**/node_modules/**"]')
  throw new Error('engine/.oxlintrc.json: set ignorePatterns to ["**/node_modules/**"].');
const eslintIgnores = execFileSync(
  "git",
  [
    "-C",
    root,
    "ls-files",
    "-z",
    "--cached",
    "--others",
    "--",
    ".eslintignore",
    ":(glob)engine/**/.eslintignore",
    ":(exclude,glob)**/node_modules/**",
  ],
  { encoding: "utf8" },
)
  .split("\0")
  .filter(Boolean);
if (eslintIgnores.length)
  throw new Error(
    `Remove ${eslintIgnores.join(", ")}: Oxlint skips type-checking what it ignores.`,
  );
const sources = execFileSync("git", ["-C", root, "ls-files", "-z", "--cached", "--", "engine/"], {
  encoding: "utf8",
})
  .split("\0")
  .filter((path) => /\.[cm]?[jt]sx?$/u.test(path) && !path.includes("/node_modules/"));
const ignored = spawnSync("git", ["-C", root, "check-ignore", "--no-index", "-z", "--stdin"], {
  input: sources.join("\0"),
  encoding: "utf8",
});
// Exit 1 means that no path is ignored.
if (ignored.status !== 0 && ignored.status !== 1)
  throw new Error(`git check-ignore failed: ${ignored.error?.message ?? ignored.stderr}`);
if (ignored.status === 0)
  throw new Error(
    `Tracked sources are ignored, so Oxlint does not type-check them: ${ignored.stdout
      .split("\0")
      .filter(Boolean)
      .join(", ")}. Remove the matching ignore rule (git check-ignore --no-index -v <path>).`,
  );

const allowed = new Map<string, string>();
for (const file of files.filter((path) => path.startsWith(".swarmready/oxlint-nested/"))) {
  if (!file.endsWith(".json")) throw new Error(`${file}: use a JSON allowlist fragment.`);
  const fragment = JSON.parse(readRegular(file).toString()) as {
    path?: unknown;
    sha256?: unknown;
    reason?: unknown;
  };
  if (
    typeof fragment.path !== "string" ||
    typeof fragment.sha256 !== "string" ||
    !/^[a-f0-9]{64}$/u.test(fragment.sha256) ||
    typeof fragment.reason !== "string" ||
    !fragment.reason.trim() ||
    allowed.has(fragment.path)
  )
    throw new Error(`${file}: provide a unique path, sha256 and nonempty reason.`);
  allowed.set(fragment.path, fragment.sha256);
}
for (const file of files.filter(
  (path) => path.startsWith("engine/") && path !== "engine/.oxlintrc.json",
)) {
  if (
    !/^\.oxlintrc(?:\.(?:json|jsonc|js|cjs|mjs|ts|cts|mts))?$/u.test(basename(file)) &&
    !/^oxlint\.config\.(?:js|cjs|mjs|ts|cts|mts)$/u.test(basename(file))
  )
    continue;
  const digest = createHash("sha256").update(readRegular(file)).digest("hex");
  if (allowed.get(file) !== digest)
    throw new Error(
      `${file}: remove the nested config or add a reviewed .swarmready/oxlint-nested/ JSON fragment with path, sha256 ${digest}, and reason.`,
    );
  allowed.delete(file);
}
if (allowed.size)
  throw new Error(
    `Remove stale nested Oxlint allowlist entries: ${[...allowed.keys()].join(", ")}.`,
  );
