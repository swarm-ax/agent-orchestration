/** The `OWNER/REPO` of a checkout whose origin is on github.com, as `--github-repo` takes it. */
import { checkoutRoot } from "../selection/io.ts";
import { repository } from "./ownership-source.ts";

export function githubRepoOf(dir: string, env: NodeJS.ProcessEnv): string | undefined {
  const slug = repository(checkoutRoot(dir, env));
  return slug.startsWith("github.com/") ? slug.slice("github.com/".length) : undefined;
}
