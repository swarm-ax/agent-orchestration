import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import { fileURLToPath } from "node:url";

import { PROCESS_HANG_TIMEOUT_MS } from "../process-timeout.fixture.ts";

const script = fileURLToPath(new URL("./native-coverage.ts", import.meta.url));
const base = mkdtempSync(join(tmpdir(), "ao-native-coverage-"));
after(() => rmSync(base, { recursive: true, force: true }));

function report(name: string, rows: string, args = ["--from", "v0.152.2", "--to", "v0.152.3"]) {
  const state = join(base, name);
  const folder = join(state, "agent-orchestration", "engine-calls");
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, "engine-calls-2026-12-31.jsonl"), rows);
  writeFileSync(join(folder, "engine-calls-2026-12-31.diffs.jsonl"), rows);
  const result = spawnSync(process.execPath, [script, ...args], {
    cwd: base,
    env: { PATH: process.env.PATH, XDG_STATE_HOME: state },
    encoding: "utf8",
    timeout: PROCESS_HANG_TIMEOUT_MS,
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, "");
  return result.stdout;
}

function row(command: string, patch: number, fields: object): string {
  return (
    JSON.stringify({
      v: 1,
      at: "2026-12-31T00:00:00.000Z",
      command,
      flags: [],
      ms: 1,
      skill_version: `0.152.${patch}`,
      ...fields,
    }) + "\n"
  );
}

const regression =
  row("dispatch-check", 2, { exit: 0 }).repeat(185) +
  row("dispatch-check", 2, { defer: "other" }).repeat(45) +
  row("dispatch-check", 3, { exit: 0 }).repeat(2) +
  row("dispatch-check", 3, { defer: "other" }).repeat(108);

void test("warns about the historical drop and reports one-sided samples", () => {
  const output = report(
    "drop",
    regression + row("scope", 2, { exit: 0 }).repeat(20) + row("select", 3, { exit: 0 }),
  );
  assert.equal(
    output,
    'warning: dispatch-check v0.152.2 185/230 ("other"=45) -> v0.152.3 2/110 ("other"=108) | action: run node engine/tooling/release/native-coverage.ts --from v0.152.2 --to v0.152.3\n' +
      "insufficient sample: scope v0.152.2 20/20 -> v0.152.3 0/0\n" +
      "insufficient sample: select v0.152.2 0/0 -> v0.152.3 1/1\n",
  );
});

void test("respects the strict threshold and both overrides", () => {
  const rows =
    row("select", 2, { exit: 0 }).repeat(19) +
    row("select", 2, { defer: "other" }) +
    row("select", 3, { exit: 0 }).repeat(15) +
    row("select", 3, { defer: "other" }).repeat(5);
  const pair = ["--from", "v0.152.2", "--to", "v0.152.3"];
  assert.match(report("exact", rows), /^select v0\.152\.2 19\/20/u);
  assert.match(report("lower", rows, [...pair, "--drop-pp", "19"]), /^warning: select/u);
  assert.match(
    report("minimum", rows, [...pair, "--min-calls", "21"]),
    /^insufficient sample: select/u,
  );
  assert.match(report("empty", ""), /^insufficient sample: v0\.152\.2 0\/0 -> v0\.152\.3 0\/0\n$/u);
});

void test("selects successive published tags and prints only registered names", () => {
  const git = (...args: string[]) =>
    execFileSync("git", [
      "-C",
      base,
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.invalid",
      ...args,
    ]);
  git("init", "-q");
  for (const tag of ["v0.152.2", "v0.152.3", "engine-v0.152.4"]) {
    git("commit", "-qm", "fixture", "--allow-empty");
    git("tag", "-a", tag, "-m", tag);
  }
  const output = report(
    "tags",
    regression +
      row("select", 3, { exit: 0, shadow: "same", args: ["/private/path"] }) +
      row("select", 3, { exit: 0, shadow: "failed" }) +
      row("select", 3, { exit: 7, shadow: "sampled-out" }) +
      row("select", 3, { defer: "/private/path\nledger-secret" }) +
      row("/private/path", 3, { exit: 0 }) +
      row("scope", 4, { exit: 0 }) +
      row("scope", 3, { exit: 0, skill_version: undefined }) +
      row("scope", 3, { exit: 0 }).trimEnd(),
    ["--ref", "HEAD"],
  );
  assert.match(output, /^warning: dispatch-check v0\.152\.2 185\/230/u);
  assert.match(output, /insufficient sample: select v0\.152\.2 0\/0 -> v0\.152\.3 1\/4\n$/u);
  assert.doesNotMatch(output, /private|secret|scope|0\.152\.4/u);
});

void test("diagnoses invalid options and missing release tags without echoing input", () => {
  const pair = ["--from", "v0.152.2", "--to", "v0.152.3"];
  assert.match(
    report("invalid-drop", "", [...pair, "--drop-pp", ""]),
    /unavailable: drop threshold must be an integer from 0 to 100/u,
  );
  assert.match(
    report("invalid-ref", "", ["--ref", "/private/invalid-ref"]),
    /^insufficient sample: native coverage unavailable: could not find two skill release tags\n$/u,
  );
});
