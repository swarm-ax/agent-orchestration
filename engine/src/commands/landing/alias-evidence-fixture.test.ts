import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { TestContext } from "node:test";

import { landCheckCmd } from "./entry-p9b.ts";
import { sortedCompactDigest } from "./forge/markers.ts";
import { pyJsonLoads } from "./forge/py-json.ts";
import {
  cleanRow,
  git,
  github,
  makeAdapter,
  makeRepoFixture,
  runPy,
} from "./node-compositor-fixture.test.ts";

export type Host = "github" | "forge";
type Row = Record<string, unknown>;
export type Kit = Record<"target" | "issue" | "path" | "base" | "head", string> & {
  /** The identity that a fetch of this project proves for an item. */
  fact: (kind: string, item: string, route?: string) => Row;
  /** The row that corrects the identity of `row`. */
  correct: (row: Row, identity: Row, fields?: Row) => Row;
  row: (fields?: Row) => Row;
  plan: (label?: string, fields?: Row) => Row[];
};
export type Call = {
  host: Host;
  source: "live" | "saved" | "absent";
  rows: (kit: Kit) => Row[];
  linked?: boolean;
  ref?: (kit: Kit) => string;
  /** The `--target` as typed. GitHub answers with the canonical one, another forge with this one. */
  target?: (kit: Kit) => string;
  /** Runs in the checkout without `--repo`. */
  here?: boolean;
  /** Names the assets through a symbolic link. */
  link?: boolean;
  more?: string[];
  renamed?: string[];
  /** The policy of the head: `example`, unless this names another or deletes it. */
  last?: string | Uint8Array | null;
  shallow?: boolean;
  sibling?: boolean;
  /** The policy of a remote tip that the head does not descend from. */
  upstream?: string;
  assets?: string | ((kit: Kit) => string);
};

export const work = { event: "implementation", role: "implementer", model: "m", result: undefined };
export const three = (row: (run_id: string) => Row): Row[] => ["a", "b", "c"].map(row);

const policy = (...names: string[]) =>
  `## Orchestration\n${names.map((name) => `- Repo-name: ${name}\n`).join("")}- Land: squash merge\n`;

function commit(repo: string, file: string, text: string | Uint8Array | null) {
  if (text === null) rmSync(join(repo, file));
  else writeFileSync(join(repo, file), text);
  git(repo, ["add", "."]);
  git(repo, ["commit", "-qm", file]);
  return git(repo, ["rev-parse", "HEAD"]);
}

function history(call: Call, fx: ReturnType<typeof makeRepoFixture>) {
  const { repo, base } = fx;
  let { head } = fx;
  for (const text of call.renamed ?? []) commit(repo, "AGENTS.md", text);
  const last = call.last === undefined && call.renamed ? policy("example") : call.last;
  if (last !== undefined) head = commit(repo, "AGENTS.md", last);
  if (call.shallow === true) {
    writeFileSync(join(repo, ".git/shallow"), base + "\n");
    assert.equal(git(repo, ["rev-parse", "--is-shallow-repository"]), "true");
  }
  git(repo, ["checkout", "-qb", "sibling", base]);
  const sibling = commit(repo, "sibling.txt", "other work\n");
  const onSibling = call.sibling === true;
  const tip = call.upstream === undefined ? base : commit(repo, "AGENTS.md", call.upstream);
  git(repo, ["update-ref", "refs/remotes/origin/main", tip]);
  git(repo, ["checkout", "-q", onSibling && call.source === "absent" ? "sibling" : "feat"]);
  return { head, tip, pull: onSibling ? sibling : head };
}

function kitOf(host: Host, base: string, head: string): Kit {
  const [authority, path] =
    host === "github" ? ["github.com", "org/demo"] : ["forge.example", "team/example"];
  const project = `${authority}/${path}`;
  const [target, issue] = [`${project}#7`, `${project}#42`];
  const id = { version: 1, authority, repo_path: path };
  const fact = (kind: string, item_id: string, route?: string): Row => ({
    ...id,
    kind,
    item_id,
    proof: { fetch: project, ...(route === undefined ? {} : { route }) },
  });
  const correct = (row: Row, identity: Row, fields: Row = {}): Row => ({
    event: "identity-correction",
    repo: row["repo"],
    row_digest: sortedCompactDigest(pyJsonLoads(JSON.stringify(row))),
    identity,
    ts: "2026-12-26T10:00:00Z",
    ...fields,
  });
  const row = (fields: Row = {}): Row => {
    const ref = typeof fields["ref"] === "string" ? fields["ref"] : target;
    const identities: Row = {
      [target]: fact(host === "github" ? "pr" : "unknown", "7"),
      [issue]: fact("issue", "42", "issues"),
    };
    const review = { ...cleanRow(target, base, head, "r"), repo: "candidate", result: "findings" };
    return { ...review, ref_identity: identities[ref], ...fields };
  };
  const plan = (label = "work", fields: Row = {}) => {
    const namespace = fields["repo"] ?? "candidate";
    const ref_identity = { version: 1, kind: "local", namespace, local_id: label };
    const local = { ref: label, run_id: label, ref_identity, ...fields };
    return [row({ ...local, ...work }), row({ ...local, result: "clean" })];
  };
  return { target, issue, path, base, head, fact, correct, row, plan };
}

type Ran<Reply> = { reply: Reply; wrote: boolean; calls: string };

export function answers(
  t: TestContext,
  call: Call,
): { python: Ran<ReturnType<typeof runPy>>; native: Ran<ReturnType<typeof landCheckCmd>> } {
  const fx = makeRepoFixture(policy("example"));
  const { dir, repo, base, assets } = fx;
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { head, tip, pull } = history(call, fx);
  const kit = kitOf(call.host, base, head);
  const { target } = kit;
  const project = target.slice(0, -2);
  const origin =
    call.host === "github" ? `https://${project}.git` : `git@forge.example:team/example`;
  git(repo, ["remote", "set-url", "origin", origin]);
  const files = {
    ledger: join(dir, "state/ledger.jsonl"),
    gates: join(dir, "state/gates.json"),
    receipt: join(dir, "receipt"),
    calls: join(dir, "calls"),
  };
  const linked = call.linked === true ? { linked_issues: [kit.issue] } : {};
  const typed = call.target?.(kit) ?? target;
  const state = JSON.stringify({
    repo: project,
    target: call.host === "github" ? target : typed,
    base: tip,
    head: pull,
    base_ref: "main",
    ...linked,
  });
  const named = call.link === true ? join(dir, "link.yaml") : assets;
  if (call.link === true) symlinkSync(assets, named);
  const args = call.here === true ? [] : ["--repo", repo];
  args.push("--ref", call.ref?.(kit) ?? target, "--risk", "low", "--repo-name", "candidate");
  args.push("--ledger", files.ledger, "--assets", named);
  let env = fx.env;
  if (call.source === "live" && call.host === "github") {
    const bin = join(dir, "bin");
    mkdirSync(bin);
    env = github(
      { ...fx, base: tip, head: pull, calls: files.calls, bin },
      false,
      call.linked !== true,
    );
    args.push("--adapter", "github");
  } else if (call.source === "live") {
    const log = `open(${JSON.stringify(files.calls)}, "a").write("read\\n")`;
    const read = makeAdapter(join(dir, "read.py"), `${log}\nprint(${JSON.stringify(state)})`);
    args.push("--adapter", read);
  } else if (call.source === "saved") {
    writeFileSync(join(dir, "forge.json"), state);
    args.push("--forge-state", join(dir, "forge.json"));
  }
  if (call.source !== "absent") args.push("--target", typed, "--write-receipt", files.receipt);
  args.push(...(call.more ?? []));
  const settings =
    readFileSync(assets, "utf8") +
    (typeof call.assets === "function" ? call.assets(kit) : (call.assets ?? ""));
  const data = call
    .rows(kit)
    .map((row) => JSON.stringify(row) + "\n")
    .join("");
  const on = <T>(run: () => T) => {
    // The state directory also remembers the gate events of the run before.
    for (const file of [dirname(files.ledger), files.receipt, files.calls])
      rmSync(file, { recursive: true, force: true });
    mkdirSync(dirname(files.ledger));
    writeFileSync(assets, settings);
    writeFileSync(files.ledger, data);
    const reply = run();
    const wrote = [files.gates, files.receipt].some((file) => existsSync(file));
    return {
      reply,
      wrote: wrote || readFileSync(files.ledger, "utf8") !== data,
      calls: existsSync(files.calls) ? readFileSync(files.calls, "utf8") : "",
    };
  };
  return {
    python: on(() => runPy(args, repo, env)),
    native: on(() => landCheckCmd(args, { cwd: repo, env })),
  };
}

export const policies = {
  duplicate: policy("a", "b"),
  old: policy("oldname"),
  invalid: policy("oldname").replace("squash merge", "bogus"),
};
