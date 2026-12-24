import { spawnSync } from "node:child_process";

export type Forge = {
  publish(tag: string, notes: string, assets: string[], latest: boolean): void;
};

/** GitHub releases of `repository` through the gh CLI, which reads its token from GH_TOKEN. */
export function githubForge(repository: string): Forge {
  return {
    publish(tag, notes, assets, latest) {
      const args = ["release", "create", tag, ...assets, "--verify-tag", `--latest=${latest}`];
      const options = ["--title", tag, "--notes", notes, "--repo", repository];
      const result = spawnSync("gh", [...args, ...options], { encoding: "utf8" });
      if (result.status !== 0)
        throw new Error(
          `gh release create ${tag}: ${result.error?.message ?? result.stderr.trim()}`,
        );
    },
  };
}
