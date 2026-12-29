import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { lstatSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

import {
  fixture,
  jsonLine,
  provenRound,
  pythonSelect,
  taken,
  type Box,
} from "../../tooling/parity/select-journal-fixture.ts";
import { writeGuard } from "../slice-router/wrote.ts";
import { runSelect } from "./entry.ts";

const repo = "github.com/swarm-ax/agent-orchestration";
const args = (ref: string) => [
  "--role",
  "reviewer",
  "--implementer",
  "claude-opus-5-5",
  "--complexity",
  "standard",
  "--risk",
  "low",
  "--run-id",
  "turn-1",
  "--available",
  "claude:claude-sonnet-5-5,codex:gpt-6-2-sol",
  "--ref",
  ref,
  "--repo",
  "orchard",
];

const unverified = (claim: string, item_id: string) => ({
  version: 1,
  kind: "unverified",
  item_kind: "unknown",
  item_id,
  claim,
});

const fetched = (endpoint: string, item_id: string) => ({
  version: 1,
  authority: "github.com",
  repo_path: endpoint.slice("github.com/".length),
  kind: "pr",
  item_id,
  proof: { fetch: endpoint },
});

function fetchRemote(b: Box, url: string) {
  execFileSync("git", ["remote", "add", "upstream", url], { cwd: b.work, env: b.env.env });
}

function answers(ref: string, identity: object, remote?: string) {
  fixture((b) => {
    if (remote === undefined)
      execFileSync("git", ["remote", "remove", "origin"], { cwd: b.work, env: b.env.env });
    else fetchRemote(b, remote);
    const argv = args(ref);
    const result = runSelect(argv, b.env);
    if (result.kind !== "handled") assert.fail(JSON.stringify(result));
    const actual = taken(b, "", {
      exit: result.exitCode,
      stdout: result.stdout,
      stderr: result.stderr,
    });
    const p = pythonSelect(b, argv);
    const expected = taken(b, "", { exit: p.status, stdout: p.stdout, stderr: p.stderr });
    assert.equal(expected.exit, 0, expected.stdout + expected.stderr);
    const [receipt] = expected.rows as { ref_identity: unknown }[];
    assert.deepEqual(receipt?.ref_identity, identity);
    assert.deepEqual(actual, expected);
  });
}

for (const item of ["2642-pr1", "842-d3", "fc-2"]) {
  await test(`select proves ${repo}#${item} from a fetch remote`, () =>
    answers(
      `${repo}#${item}`,
      fetched(repo, item),
      "https://github.com/Swarm-AX/Agent-Orchestration.git",
    ));
  await test(`select records ${repo}#${item} without fetch proof`, () =>
    answers(`${repo}#${item}`, unverified(repo, item)));
  await test(`select records #${item} without a claimed item or repository`, () =>
    answers(`#${item}`, unverified("", "")));
}

await test("select strips .git and folds the GitHub path for proof, preserving item case", () =>
  answers(
    "github.com/OWNER/Repo.git#FoO",
    fetched("github.com/owner/repo", "FoO"),
    "ssh://git@ssh.github.com:443/Owner/Repo.git",
  ));
await test("select strips .git from the claim without folding its path", () =>
  answers("github.com/Owner/Repo.git#foo", unverified("github.com/Owner/Repo", "foo")));
await test("select leaves the unproved claim empty with an uppercase GitHub host", () =>
  answers("GitHub.COM/Owner/Repo#foo", unverified("", "foo")));
await test("select preserves pr-foo as a local label", () =>
  answers("pr-foo", { version: 1, kind: "local", namespace: "orchard", local_id: "pr-foo" }));

await test("select preserves a plan ref as a local identity", () => {
  const ref = "plan:need-match-parity";
  answers(ref, { version: 1, kind: "local", namespace: "orchard", local_id: ref });
});

for (const [route, kind] of [
  ["pull", "pr"],
  ["issues", "issue"],
] as const) {
  const ref = `https://${repo}/${route}/2632`;
  await test(`select proves a GitHub ${route} URL and records its route`, () =>
    answers(
      ref,
      { ...fetched(repo, "2632"), kind, proof: { fetch: repo, route } },
      "git@github.com:Swarm-AX/Agent-Orchestration.git",
    ));
  await test(`select records an unproved GitHub ${route} URL as a claim`, () =>
    answers(ref, { ...unverified(repo, "2632"), item_kind: kind }));
}

function snapshot(root: string) {
  return readdirSync(root, { recursive: true, encoding: "utf8" })
    .sort()
    .map((name) => {
      const path = join(root, name);
      return [name, lstatSync(path).isFile() ? readFileSync(path) : undefined];
    });
}

type Oracle = ReturnType<typeof pythonSelect>;

function defers(
  ref: string,
  reason: string,
  ledger = "",
  oracle?: (result: Oracle, box: Box) => void,
) {
  fixture((b) => {
    writeFileSync(b.ledger, ledger);
    const argv = args(ref);
    const before = snapshot(b.root);
    b.env.selectHooks = { beforeLock: () => assert.fail("deferred after lock admission") };
    assert.deepEqual(runSelect(argv, b.env), { kind: "defer", reason });
    assert.deepEqual(snapshot(b.root), before);
    assert.equal(writeGuard(["select", ...argv]), undefined);
    if (oracle !== undefined) oracle(pythonSelect(b, argv), b);
  });
}

const expectSuccess = (result: Oracle) =>
  assert.equal(result.status, 0, result.stdout + result.stderr);

for (const ref of [
  "github.com-swarm-ax-agent-orchestration#2632",
  "https://gitlab.com/acme/orchard/merge_requests/2632",
  "https://github.com/swarm-ax/agent-orchestration.git/pull/2632",
  "https:-github.com-swarm-ax-agent-orchestration-pull-2632",
  "#",
  "#foo/bar",
  "foo#bar",
  "r#7",
]) {
  await test(`select defers without writes for ${ref}`, () =>
    defers(ref, "ref form needs the claim rules", "", expectSuccess));
}
await test("select defers without writes for #0", () =>
  defers("#0", "a ref Python reads another way", "", expectSuccess));

for (const event of ["select-receipt", "select", "dispatch-check"]) {
  await test(`a flattened ${event} beside a proven round still defers`, () => {
    const round = provenRound(0, 42);
    const flat = {
      event,
      repo: "orchard",
      ref: "github.com-acme-orchard#42",
      ref_identity: round["ref_identity"],
      run_id: "prior",
    };
    defers("#42", "other rows name the pull request", jsonLine(flat) + jsonLine(round));
  });
}

for (const ref of ["#fc-2", `${repo}#fc-2`]) {
  await test(`${ref} defers when a historical round can name the claim`, () => {
    const round = provenRound(0, 7, "prior", {
      ref: "github.com-acme-orchard#fc-2",
      ref_identity: fetched(repo, "fc-2"),
    });
    defers(ref, "other rows name the pull request", jsonLine(round));
  });
}

function legacyRounds(label: string, count: number): string {
  return Array.from({ length: count }, (_, i) =>
    jsonLine(provenRound(i, 7, `prior-${i}`, { ref: label, ref_identity: undefined })),
  ).join("");
}

await test("a pull URL with ambiguous legacy rounds still hands off without writes", () =>
  defers(
    "https://github.com/acme/orchard/pull/7",
    "other rows name the pull request",
    legacyRounds("#7", 3),
    (result) => assert.equal(result.status, 3, result.stdout + result.stderr),
  ));

const trailingHyphenCases = [
  { ref: "#fc-2-", ledger: legacyRounds("#fc-2", 3), status: 3, label: "three rounds" },
  {
    ref: "#fc-2-",
    ledger: jsonLine({ event: "review-cap", repo: "orchard", ref: "#fc-2", decision: "ask" }),
    status: 3,
    label: "a saved cap",
  },
  { ref: "#fc-2-", ledger: legacyRounds("#fc-2", 1), status: 0, label: "one round" },
  {
    ref: `${repo}#fc-2-`,
    ledger: legacyRounds("github.com-swarm-ax-agent-orchestration#fc-2", 3),
    status: 3,
    label: "three flattened rounds",
  },
  { ref: "#foo--", ledger: legacyRounds("#foo", 3), status: 3, label: "three rounds" },
];

for (const { ref, ledger, status, label } of trailingHyphenCases) {
  await test(`select defers without writes for ${ref} beside ${label}`, () =>
    defers(ref, "ref form needs the claim rules", ledger, (result, b) => {
      assert.equal(result.status, status, result.stdout + result.stderr);
      assert.ok(result.stdout.startsWith(status === 3 ? "action: " : "advisory: "), result.stdout);
      if (status === 0) assert.ok(readFileSync(b.ledger, "utf8").includes('"ref_shadow"'));
    }));
}

for (const item of ["fc-2.", "fc-2:"]) {
  await test(`select preserves punctuation in #${item}`, () =>
    answers(`#${item}`, unverified("", "")));
}
