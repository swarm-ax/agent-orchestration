// L3 end to end (#617, CRA #1329 P2-1): the real Node CLI (`src/cli.ts`) under engine `ts` runs
// Python's review-round through the router's follow hook, then the L2 bridge. Each step also runs
// with lineage off, which is today's path (Python alone), over a twin ledger in the same checkout:
// stdout and rc must match. The bridge says on stderr that the review options are not ported, so no
// round certifies; Python's close-and-redesign at the cap still closes v1 in the store. A broken
// store and a SIGINT while Python runs keep Python's stdout and rc too.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { testCliEntry } from "../../../tooling/test-cli-entry.ts";
import { listRecentPrLineage, openStateStore } from "../../state-store/entry.ts";
import { gitEnv, temp } from "../landing/forge/merged-lineage-harness.process.test.ts";
import { certified, pr, ranged, v4 } from "./round-e2e-harness.process.test.ts";

const cli = testCliEntry();
const UNPORTED =
  "lineage: round not certified (the review options are not ported); Python's round stands without its certified blobs\n";

/** An assets file opting into engine `ts`, in its own directory, so its ledger is its own. */
function side(name: string): string {
  const dir = join(temp, name);
  mkdirSync(dir);
  const assets = join(dir, "assets.yaml");
  // Exercise the Python bridge through an overlay, even on a checkout with no remote HEAD.
  writeFileSync(assets, "harnesses: {}\npreferences:\n  runtime:\n    engine: ts\n");
  return assets;
}

/** The CLI's environment: lineage on with `store`, off without it. */
function envOf(home: string, assets: string, store?: string): Record<string, string> {
  return {
    ...gitEnv,
    HOME: home,
    XDG_STATE_HOME: join(home, "state"),
    AGENT_ORCHESTRATION_ASSETS: assets,
    AO_LEDGER_INDEX: "0",
    ...(store === undefined ? {} : { AO_DAEMON_STATE_STORE: store }),
  };
}

const run = (argv: readonly string[], env: Record<string, string>) =>
  spawnSync(process.execPath, [cli, "review-round", ...argv], { encoding: "utf8", env });

function closed(stateDb: string): string[][] {
  const store = openStateStore(stateDb, { nowMs: 1 });
  try {
    return listRecentPrLineage(store, "r", 0).map((entry) => [entry.prRef, entry.closedHeadSha]);
  } finally {
    store.close();
  }
}

void test("the CLI's review-round keeps Python's stdout and rc, and its close reaches the store (L3)", () => {
  const checkout = pr("l3-cli");
  const { cwd, base, head: h1 } = checkout;
  const home = join(temp, "l3-cli-home");
  mkdirSync(home);
  const report = join(home, "report.md");
  writeFileSync(report, "VERDICT: clean\n");
  const stateDb = v4("l3-cli.sqlite");
  const [bridged, alone] = [side("l3-cli-bridged"), side("l3-cli-alone")];
  const step = (argv: readonly string[]) => {
    const ours = run([...argv, "--repo-dir", cwd], envOf(home, bridged, stateDb));
    const python = run([...argv, "--repo-dir", cwd], envOf(home, alone));
    assert.deepEqual([ours.status, ours.stdout], [python.status, python.stdout], ours.stderr);
    return { rc: ours.status, stdout: python.stdout, said: ours.stderr.replace(python.stderr, "") };
  };
  const clean = ["--ref", "v1", "--run-id", "r1", "--from-report", report, ...ranged(base, h1)];
  const first = step(clean);
  assert.deepEqual([first.rc, first.said], [0, UNPORTED]);
  assert.deepEqual(certified(stateDb), []);
  // Two blocked rounds reach the cap; Python's close-and-redesign closes v1 at its newest range.
  const blocked = (count: number) => [
    "--result",
    "findings",
    "--finding-class",
    `security=${count}`,
  ];
  checkout.write("lib/b.ts", "export const b = 1;\nexport const grown = 1;\n");
  const h2 = checkout.commit("v1 grows");
  assert.equal(step(["--ref", "v1", "--run-id", "r2", ...blocked(2), ...ranged(base, h2)]).rc, 0);
  checkout.write("lib/b.ts", "export const b = 1;\nexport const grown = 2;\n");
  const h3 = checkout.commit("v1 grows again");
  assert.equal(step(["--ref", "v1", "--run-id", "r3", ...blocked(1), ...ranged(base, h3)]).rc, 0);
  // A broken store says why on stderr, and Python's stdout and rc stand: the twin ledger is
  // the bridged one so far, so Python decides the same close.
  const broken = side("l3-cli-broken");
  copyFileSync(
    join(temp, "l3-cli-bridged", "ledger.jsonl"),
    join(temp, "l3-cli-broken", "ledger.jsonl"),
  );
  const junk = join(home, "junk.sqlite");
  writeFileSync(junk, "not sqlite\n");
  const cap = ["--ref", "v1", "--cap", "--close-and-redesign", "--repo-dir", cwd];
  const failed = run(cap, envOf(home, broken, junk));
  const capped = step(["--ref", "v1", "--cap", "--close-and-redesign"]);
  assert.deepEqual([capped.rc, capped.said, closed(stateDb)], [0, "", [["v1", h3]]]);
  assert.deepEqual([failed.status, failed.stdout], [capped.rc, capped.stdout]);
  assert.ok(failed.stderr.includes("lineage: redesign close not recorded ("), failed.stderr);
});

void test("a SIGINT while Python runs reaches Python, and the CLI exits with its status (L3)", async () => {
  const { cwd, base, head } = pr("l3-sigint");
  // Python's stand-in appends another run's round and a close to the ledger beside the assets,
  // says it started, and sleeps until the signal: the bridge then closes v1 after it.
  const rows = [
    { event: "review-round", repo: "r", ref: "v1", run_id: "r0", base, head, result: "findings" },
    { event: "review-cap", repo: "r", ref: "v1", decision: "close-and-redesign" },
  ].map((row) => `'${JSON.stringify(row)}'`);
  const shims = join(temp, "l3-sigint-bin");
  mkdirSync(shims);
  const ledger = '"$(dirname "$AGENT_ORCHESTRATION_ASSETS")/ledger.jsonl"';
  const script = `printf '%s\\n' ${rows.join(" ")} >> ${ledger}\necho started\nexec sleep 30\n`;
  writeFileSync(join(shims, "python3"), `#!/bin/sh\n${script}`);
  chmodSync(join(shims, "python3"), 0o755);
  const home = join(temp, "l3-sigint-home");
  mkdirSync(home);
  const interrupted = async (env: Record<string, string>) => {
    const child = spawn(
      process.execPath,
      [cli, "review-round", "--ref", "v1", "--run-id", "r1", "--land"],
      {
        cwd,
        env: { ...env, PATH: `${shims}:${env.PATH ?? ""}` },
      },
    );
    let [stdout, stderr] = ["", ""];
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => (stderr += chunk));
    const status = new Promise<number | null>((resolve) => child.once("close", resolve));
    const started = new Promise<boolean>((resolve) => {
      child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
        stdout += chunk;
        if (stdout.includes("started")) resolve(true);
      });
      void status.then(() => resolve(false));
    });
    assert.ok(await started, stderr);
    child.kill("SIGINT");
    return [await status, stdout, stderr];
  };
  const stateDb = v4("l3-sigint.sqlite");
  const ours = await interrupted(envOf(home, side("l3-sigint-bridged"), stateDb));
  const python = await interrupted(envOf(home, side("l3-sigint-alone")));
  assert.deepEqual(ours, [130, "started\n", ""]);
  assert.deepEqual([python, closed(stateDb)], [ours, [["v1", head]]]);
});

void test("a stderr its reader closed keeps Python's stdout and rc (l3-r1 F2)", async () => {
  // The clean round's note meets EPIPE once Python has exited; Python's rc 0 stands.
  const { cwd, base, head } = pr("l3-epipe");
  const home = join(temp, "l3-epipe-home");
  mkdirSync(home);
  const report = join(home, "report.md");
  writeFileSync(report, "VERDICT: clean\n");
  const argv = ["--ref", "v1", "--run-id", "r1", "--from-report", report, ...ranged(base, head)];
  const unread = async (env: Record<string, string>) => {
    const child = spawn(process.execPath, [cli, "review-round", ...argv, "--repo-dir", cwd], {
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    child.stderr.destroy();
    let stdout = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => (stdout += chunk));
    const status = await new Promise<number | null>((resolve) => child.once("close", resolve));
    return [status, stdout];
  };
  const stateDb = v4("l3-epipe.sqlite");
  const ours = await unread(envOf(home, side("l3-epipe-bridged"), stateDb));
  const python = await unread(envOf(home, side("l3-epipe-alone")));
  assert.deepEqual([ours, ours[0]], [python, 0]);
});
