import { mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { TestContext } from "node:test";

import { cleanRef } from "../../projection/clean-ref.ts";
import { loadTextCatalog } from "../../reviewer-selection/entry.ts";
import { catalogFile, ledgerEntries, reviewOptions } from "../review/entry.ts";
import { fullRanges } from "./full-ranges.ts";
import { cleanRow, git, github, makeRepoFixture, runPy } from "./node-compositor-fixture.test.ts";
import { nodeCheckoutGit } from "./node-target.ts";
import { projectPlan } from "./plan-projection.ts";

type Input = Parameters<typeof projectPlan>;
type LandingPolicy = Input[3]["policy"];
type RC = Parameters<typeof fullRanges>[0];
const target = "github.com/org/demo#7";
export type Row = Readonly<Record<string, unknown>>;
export type Projection = ReturnType<typeof projectPlan>;

type Named = "common" | "implementation" | "review";
export type Fixture = Readonly<
  Record<"base" | "head" | "older" | "repo" | "assets" | "ledger", string> & {
    env: Readonly<Record<string, string>>;
    rows: Readonly<Record<Named, Row>> & { readonly start: readonly Row[] };
    write: (rows: readonly Row[]) => void;
    files: () => unknown;
    project: (at?: Partial<LandingPolicy>) => Projection;
    python: () => ReturnType<typeof runPy> & { published: boolean };
  }
>;

export function fixture(t: TestContext, label: string, fixed = false): Fixture {
  const fx = makeRepoFixture("## Orchestration\n- Repo-name: demo\n- Land: squash merge\n");
  const { dir, repo, assets, base, head: older } = fx;
  if (fixed) {
    writeFileSync(join(repo, "feat.txt"), "fixed\n");
    git(repo, ["commit", "-am", "fix"]);
  }
  const head = git(repo, ["rev-parse", "HEAD"]);
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const [bin, work] = [join(dir, "bin"), join(dir, "work")];
  mkdirSync(bin);
  mkdirSync(work);
  const gh = github({ ...fx, head, bin, calls: join(dir, "calls") }, false, true);
  const env = { ...gh, AO_NO_DAEMON: "1", LANG: "C.UTF-8" };
  writeFileSync(assets, "  landing:\n    merge_queue: off\n", { flag: "a" });
  const [ledger, receipt] = [join(work, "ledger.jsonl"), join(work, "receipt")];
  const args = ["--ref", target, "--target", target, "--repo", repo, "--risk", "low"];
  args.push("--ledger", ledger, "--assets", assets, "--write-receipt", receipt);
  args.push("--adapter", "github", "--plan-ref=" + label);
  const ref_identity = { kind: "local", version: 1, namespace: "demo", local_id: label };
  const common = { repo: "demo", ref: cleanRef(label) ?? label, ref_identity };
  const author = { event: "implementation", role: "implementer", model: "gpt-5.4" };
  const implementation = { ...common, ...author, base, head };
  const review = { ...cleanRow(label, base, head, "r"), ...common };
  const write = (rows: readonly Row[]) => {
    writeFileSync(ledger, rows.map((row) => JSON.stringify(row) + "\n").join(""));
  };
  const options = reviewOptions({ map: new Map(), text: "" }, {});
  const names = new Set(["demo"]);
  const policy = {
    ref: target,
    repo: "demo",
    names,
    trustedNames: names,
    aliases: new Map(),
    legacyItem: null,
    signal: "none",
    required: false,
    options,
    approvalAssets: new Map(),
  } as unknown as LandingPolicy;
  const checkout = nodeCheckoutGit({ env, cwd: repo, out: () => undefined }, repo);
  const a: Input[0] = {
    ref: target,
    target,
    repo,
    risk: "low",
    ledger,
    assets,
    base,
    head,
    write_receipt: receipt,
    adapter: "github",
    plan_ref: label,
  };
  const project = (at: Partial<LandingPolicy> = {}): Projection => {
    const entries = ledgerEntries(ledger, { strict: true });
    const lp = { ...policy, ...at };
    const rc = { a, git: checkout, pol: { lp }, pre: { repoDir: repo }, entries } as unknown as RC;
    return projectPlan(a, "demo", entries, {
      git: checkout,
      aliases: new Map(),
      repoDir: repo,
      ledger,
      catalog: "catalog",
      links: [],
      policy: lp,
      loadCatalog: () => loadTextCatalog(catalogFile(undefined, env), assets),
      matchRange: (rows) => fullRanges(rc, rows, base, head),
    });
  };
  const python = () => {
    writeFileSync(receipt, "existing");
    const result = runPy(args, repo, env);
    return { ...result, published: readFileSync(receipt, "utf8") !== "existing" };
  };
  const files = () => readdirSync(work).map((name) => [name, readFileSync(join(work, name))]);
  const rows = { common, implementation, review, start: [implementation, review] };
  return { env, base, head, older, repo, assets, ledger, files, project, python, rows, write };
}
