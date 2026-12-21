import { ALNUM, onlyChars, validNode } from "./hlc.ts";

// <root>/shards/<host>/<repo>/events.jsonl, with the lock beside it (local only, never synced).
export type ShardId = { readonly host: string; readonly repo: string };

/** The repository slot for host-level events (quota samples, circuits, heartbeats). */
export const HOST_REPO = "_host";
export const LOG_FILE = "events.jsonl";
export const LOCK_FILE = "events.lock.sqlite";

/** Repository directories: `_host`, or 1-128 of [0-9A-Za-z._+-] starting with a letter or digit. */
export function validRepo(repo: string): boolean {
  if (repo === HOST_REPO) return true;
  const head = repo.charAt(0);
  return (
    repo.length <= 128 && head !== "" && ALNUM.includes(head) && onlyChars(repo, `${ALNUM}._+-`)
  );
}

/** Map a forge path such as `owner/name` or `group/sub/name` to one path segment. */
export function repoSlug(fullName: string): string {
  const slug = fullName.replaceAll("/", "+");
  if (!validRepo(slug) || slug === HOST_REPO)
    throw new RangeError(
      "Invalid repository; action: pass a forge path of letters, digits, '.', '_', '-' and '/'",
    );
  return slug;
}

export function shardDir(root: string, shard: ShardId): string {
  if (!validNode(shard.host) || !validRepo(shard.repo))
    throw new RangeError("Invalid shard; action: use a [0-9A-Za-z_] host id and repoSlug()");
  return `${root}/shards/${shard.host}/${shard.repo}`;
}

export function shardKey(shard: ShardId): string {
  return `${shard.host}/${shard.repo}`;
}
