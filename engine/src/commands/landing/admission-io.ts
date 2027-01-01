// Command-local resources for land-check. Keep the admission stamps independent of the
// review journal: a changed identity at the effect boundary is a hold, not a retry.
import { statSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";

import type { Exec, ExecRequest } from "../../core/git-exec.ts";
import { readRegularFile } from "../../regular-file.ts";
import { gitConfigSemantic } from "../review/git-config-watch.ts";
import { nameAlternate, nodeTempTree, PyValueError, IDENTITY_CHANGED } from "./forge/entry.ts";

function checkoutRevision(root: string): string[] {
  const paths = [resolve(root, "AGENTS.md"), resolve(root, ".agents/orchestration.md")];
  let git = resolve(root, ".git");
  if (statSync(git, { throwIfNoEntry: false })?.isFile() === true) {
    paths.push(git);
    const line = readRegularFile(git, "utf8").trim();
    git = resolve(root, line.startsWith("gitdir: ") ? line.slice(8) : line);
  }
  let common = git;
  const link = resolve(git, "commondir");
  if (statSync(link, { throwIfNoEntry: false })?.isFile() === true) {
    paths.push(link);
    common = resolve(git, readRegularFile(link, "utf8").trim());
  }
  paths.push(resolve(git, "config.worktree"), resolve(common, "packed-refs"));
  for (const ref of [resolve(git, "HEAD"), resolve(common, "refs/remotes/origin/HEAD")]) {
    paths.push(ref);
    if (statSync(ref, { throwIfNoEntry: false })?.isFile() === true) {
      const target = readRegularFile(ref, "utf8").trim();
      if (target.startsWith("ref: refs/") && !target.includes(".."))
        paths.push(resolve(common, target.slice(5)));
    }
  }
  const stamps = paths.map((path) => {
    const st = statSync(path, { bigint: true, throwIfNoEntry: false });
    const stamp = st ? `${st.dev}:${st.ino}:${st.size}:${st.mtimeNs}:${st.ctimeNs}` : "-";
    return `${path}\0${stamp}`;
  });
  // By content: git rewrites this file for every branch of every linked worktree.
  return [...stamps, gitConfigSemantic(resolve(common, "config")) ?? "-"];
}

/** `moving` names the ref that may have moved since, because another check decides its new tip. */
export function admissionReader(
  root: string,
  read: () => string,
  moving: () => string | undefined = () => undefined,
): () => string {
  let before: string[];
  try {
    before = checkoutRevision(root);
  } catch {
    return () => {
      throw new PyValueError(IDENTITY_CHANGED);
    };
  }
  return () => {
    const assets = read();
    const after = checkoutRevision(root);
    const ref = moving();
    const same = (stamp: string, i: number) =>
      stamp === after[i] || (ref !== undefined && stamp.includes(`/${ref}\0`));
    if (before.length !== after.length || !before.every(same))
      throw new PyValueError(IDENTITY_CHANGED);
    return assets;
  };
}

// A replay may read a generated tree or blob in a later cat-file call. Keep it reachable
// until the command exits, including on a deferred range, without writing to the checkout.
function objectPath(exec: Exec, request: ExecRequest): string | undefined {
  const args = ["rev-parse", "--path-format=absolute", "--git-path", "objects"];
  const result = exec({ ...request, args, input: new Uint8Array() });
  if (result.kind !== "exit" || result.status !== 0) return undefined;
  const path = new TextDecoder().decode(result.stdout);
  if (
    !path.startsWith("/") ||
    path.indexOf("\n") !== path.length - 1 ||
    path.includes("\0") ||
    path.includes("\uFFFD")
  )
    return undefined;
  return path.slice(0, -1);
}

function checkoutCommand(request: ExecRequest) {
  let root = resolve(request.cwd);
  const args = request.args;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i] ?? "";
    if (arg === "-C") root = resolve(root, args[++i] ?? "");
    else if (arg.startsWith("-C")) root = resolve(root, arg.slice(2));
    else if (arg === "-c" || arg === "--config-env") i++;
    else if (!arg.startsWith("-") || arg === "--") {
      const end = args.indexOf("--", i + 1);
      const flags = args.slice(i + 1, end < 0 ? args.length : end);
      const writes =
        (arg === "merge-tree" && flags.includes("--write-tree")) ||
        (arg === "show" && flags.includes("--remerge-diff"));
      return { root, writes };
    }
  }
  return { root, writes: false };
}

export function replayObjects(base: Exec): { exec: Exec; close: () => void } {
  const directories = new Set<string>();
  const stores = new Map<string, { directory: string; alternate: string }>();
  const exec: Exec = (request) => {
    if (request.file !== "git") return base(request);
    const { root, writes } = checkoutCommand(request);
    let store = stores.get(root);
    if (!store && writes) {
      const path = objectPath(base, { ...request, cwd: root });
      if (path === undefined)
        return { kind: "error", message: "cannot locate Git objects for replay" };
      const alternate = JSON.stringify(path);
      try {
        const directory = nodeTempTree.make(resolve(tmpdir(), "orch-replay-"));
        directories.add(directory);
        nameAlternate(directory, path);
        store = { directory, alternate };
        stores.set(root, store);
      } catch {
        return {
          kind: "error",
          message: "cannot create a temporary Git object directory for replay",
        };
      }
    }
    if (!store) return base(request);
    const existing = request.env["GIT_ALTERNATE_OBJECT_DIRECTORIES"] ?? "";
    const env = {
      ...request.env,
      GIT_OBJECT_DIRECTORY: store.directory,
      GIT_ALTERNATE_OBJECT_DIRECTORIES: existing
        ? store.alternate + ":" + existing
        : store.alternate,
    };
    const args =
      writes && request.args.includes("--remerge-diff")
        ? request.args.flatMap((arg) =>
            arg === "--remerge-diff" ? [arg, "--no-show-signature"] : [arg],
          )
        : request.args;
    return base({ ...request, args, env });
  };
  return {
    exec,
    close: () => {
      const failed: string[] = [];
      for (const directory of directories)
        if (!nodeTempTree.remove(directory)) failed.push(directory);
      stores.clear();
      directories.clear();
      if (failed.length) throw new Error("Cannot remove " + failed.join(", "));
    },
  };
}
