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
