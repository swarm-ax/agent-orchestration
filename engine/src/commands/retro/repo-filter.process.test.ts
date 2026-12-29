import { join } from "node:path";

import { holdLockDb } from "../shared/lock-db.ts";
import {
  BOUND,
  c,
  later,
  NOW,
  register,
  retro,
  rows,
  start,
  TARGET,
  TRACKER,
} from "./harness.process.test.ts";

// Answered: key an explicit name or path before selecting rows; preserve raw argv for retries.
// Deferred: alias hits and basenames outside the supported retro label grammar.
// Never: open the repo argument as a path, or create a retro lock on a preflight deferral.
const names = [
  ["plain", "demo-app", {}],
  ["path", "workspace/demo-app", {}],
  [
    "alias miss",
    "workspace/demo-app",
    { home: { "assets.yaml": "preferences: {ledger: {repo_aliases: {other: demo-app}}}\n" } },
  ],
  ["trailing slash", "workspace/demo-app/", {}],
  ["surrounding whitespace", " workspace/demo-app/ ", {}],
  [
    "alias hit",
    "workspace/old",
    {
      home: { "assets.yaml": "preferences: {ledger: {repo_aliases: {old: demo-app}}}\n" },
      ...later,
    },
  ],
  ["empty", "", later],
  ["non-ASCII", "proyécto", later],
] as const;

const argv = (repo: string, ...flags: string[]) => retro("--repo", repo, ...NOW, ...flags);
const named = { assetsEnv: "home/.config/agent-orchestration/assets.yaml" };
const old = {
  event: "friction",
  repo: "demo-app",
  ts: "2026-12-21T09:00:00+00:00",
  severity: "P2",
};
const dispatch = {
  event: "dispatch",
  repo: "demo-app",
  ref: "item",
  ts: "2026-12-21T10:00:00+00:00",
  expires_at: "2026-12-21T12:00:00+00:00",
  reservation_state: "reserved",
};

const upstream = (repo: string) =>
  argv(repo, "--claim", "c1", "--upstream", TRACKER, "--target-repo", TARGET);

const approval = {
  exitCode: 0,
  stdout: `action: obtain owner approval on ${TRACKER} before filing to ${TARGET}; then rerun with --upstream-issue URL\n`,
};
const noClaim = (route: "upstream" | "filing") => ({
  exitCode: 1,
  stdout:
    route === "upstream"
      ? "action: pass the active retro's --claim before routing upstream\n"
      : "action: start a fresh retro and pass its active --claim before filing\n",
});
const priority = (repo: string) => ({
  exitCode: 1,
  stdout: `action: hold group; confirm the priority and rerun orch.py retro-check --repo ${repo} --file group --claim c1 --rows 1 --severity P2 --now ${NOW[1]}\n`,
});

await register(
  names.flatMap(([name, repo, config]) => [
    c(`upstream repo ${name}`, upstream(repo), {
      home: { "assets.yaml": "preferences: {}\n" },
      ...config,
      ledger: BOUND,
      ...("defers" in config
        ? { deferredOracle: repo === "workspace/old" ? approval : noClaim("upstream") }
        : {}),
    }),
    c(`filing repo ${name}`, argv(repo, "--file", "group", "--claim", "c1", "--rows", "1"), {
      ...config,
      ...named,
      ledger: rows(old, start()),
      skillVersion: "1.0.0",
      ...("defers" in config
        ? { deferredOracle: repo === "workspace/old" ? priority(repo) : noClaim("filing") }
        : {}),
    }),
  ]),
);

await register([
  c("upstream tracking alias with a request alias miss", upstream("workspace/elsewhere/"), {
    home: { "assets.yaml": "preferences: {ledger: {repo_aliases: {DEMO-APP: elsewhere}}}\n" },
    ledger: BOUND.replaceAll('"repo":"demo-app"', '"repo":"elsewhere"'),
    ...later,
    deferredOracle: approval,
  }),
  c("quiet upstream literal path", upstream("workspace/demo-app/"), { ledger: BOUND }),
  c(
    "dispatch literal path reads a reservation",
    argv("workspace/demo-app/", "--dispatch", "item"),
    {
      ...named,
      ledger: rows(dispatch),
      skillVersion: "1.0.0",
    },
  ),
  c(
    "dispatch release literal path finds the released reservation",
    argv("workspace/demo-app/", "--dispatch", "item", "--release"),
    {
      ...named,
      ledger: rows({ ...dispatch, reservation_state: "released" }),
      prepare: (box) => holdLockDb(join(box.adir, "ledger.jsonl.retro.lock.sqlite")).release(),
    },
  ),
]);
