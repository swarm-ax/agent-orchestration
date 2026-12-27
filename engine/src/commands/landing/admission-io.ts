// Command-local resources for land-check. Keep the admission stamps independent of the
// review journal: a changed identity at the effect boundary is a hold, not a retry.
import { readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";

import type { Exec, ExecRequest } from "../../core/git-exec.ts";
import { defer } from "../review/node-round-helpers.ts";
import { nodeTempTree } from "./forge/entry.ts";

function checkoutRevision(root: string): string {
  const paths = [resolve(root, "AGENTS.md"), resolve(root, ".agents/orchestration.md")];
  let git = resolve(root, ".git");
  if (statSync(git, { throwIfNoEntry: false })?.isFile() === true) {
    paths.push(git);
    const line = readFileSync(git, "utf8").trim();
    git = resolve(root, line.startsWith("gitdir: ") ? line.slice(8) : line);
  }
  let common = git;
  const link = resolve(git, "commondir");
  if (statSync(link, { throwIfNoEntry: false })?.isFile() === true) {
    paths.push(link);
    common = resolve(git, readFileSync(link, "utf8").trim());
  }
  paths.push(
    resolve(git, "config.worktree"),
    resolve(common, "config"),
    resolve(common, "packed-refs"),
  );
  for (const ref of [resolve(git, "HEAD"), resolve(common, "refs/remotes/origin/HEAD")]) {
    paths.push(ref);
    if (statSync(ref, { throwIfNoEntry: false })?.isFile() === true) {
      const target = readFileSync(ref, "utf8").trim();
      if (target.startsWith("ref: refs/") && !target.includes(".."))
        paths.push(resolve(common, target.slice(5)));
    }
  }
  return paths
    .map((path) => {
      const st = statSync(path, { bigint: true, throwIfNoEntry: false });
      return st ? [st.dev, st.ino, st.size, st.mtimeNs, st.ctimeNs].join(":") : "-";
    })
    .join("/");
}

export function admissionReader(root: string, read: () => string): () => string {
  let before: string;
  try {
    before = checkoutRevision(root);
  } catch {
    return () => defer("unsupported Git checkout");
  }
  return () => {
    const assets = read();
    if (checkoutRevision(root) !== before) defer("landing inputs changed");
    return assets;
  };
}

// A replay may read a generated tree or blob in a later cat-file call. Keep it reachable
// until the command exits, including on a deferred range, without writing to the checkout.
function objectPath(exec: Exec, request: ExecRequest): string {
  const args = ["rev-parse", "--path-format=absolute", "--git-path", "objects"];
  const result = exec({ ...request, args, input: new Uint8Array() });
  if (result.kind !== "exit" || result.status !== 0) return defer("unsupported Git checkout");
  const path = new TextDecoder().decode(result.stdout);
  if (!path.startsWith("/") || !path.endsWith("\n") || path.includes("\uFFFD"))
    return defer("unsupported Git checkout");
  return path.slice(0, -1);
}

export function replayObjects(base: Exec): { exec: Exec; close: () => void } {
  let directory = "";
  let root = "";
  let alternate = "";
  const exec: Exec = (request) => {
    if (request.file !== "git") return base(request);
    const args = request.args;
    if (!directory && (args.includes("--write-tree") || args.includes("--remerge-diff"))) {
      root = request.cwd;
      alternate = JSON.stringify(objectPath(base, request));
      try {
        directory = nodeTempTree.make(resolve(tmpdir(), "orch-replay-"));
      } catch {
        return defer("unsupported Git checkout");
      }
    }
    if (!directory || request.cwd !== root) return base(request);
    const env = {
      ...request.env,
      GIT_OBJECT_DIRECTORY: directory,
      GIT_ALTERNATE_OBJECT_DIRECTORIES: alternate,
    };
    return base({ ...request, env });
  };
  return {
    exec,
    close: () => {
      if (directory && !nodeTempTree.remove(directory))
        throw new Error("Cannot remove " + directory);
    },
  };
}
