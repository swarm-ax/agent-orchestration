import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";

import { guardDefer } from "../../tooling/parity/write-guard.ts";
import { runDispatchCheck } from "./entry.ts";
import { flags, lines, receipt, sandbox, type Case } from "./verdict-harness.process.test.ts";

const ref = "#12";
const ledger = lines(
  receipt({
    ref,
    exact_shorthand: true,
    ref_identity: {
      version: 1,
      kind: "unverified",
      item_kind: "unknown",
      item_id: "12",
      claim: "",
    },
  }),
);

function withCaller(
  spec: Partial<Case>,
  assertDispatch: (
    box: ReturnType<typeof sandbox>,
    dispatch: (dir: string) => ReturnType<typeof runDispatchCheck>,
  ) => void,
): void {
  const base = mkdtempSync("/tmp/dispatch-shorthand-checkout-");
  try {
    const box = sandbox({ name: "named checkout", cwd: "../caller", ledger, ...spec }, base);
    const dispatch = (dir: string) => {
      const args = flags({ "--ref": ref, "--repo-dir": dir });
      return guardDefer(["dispatch-check", ...args], () =>
        runDispatchCheck(args, {
          cwd: box.cwd,
          repoRoot: box.cwd,
          assetsPath: box.env.AGENT_ORCHESTRATION_ASSETS,
          env: box.env,
        }),
      );
    };
    assertDispatch(box, dispatch);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
}

void test("dispatch-check binds shorthand from outside the named checkout", () => {
  withCaller({}, (box, dispatch) => {
    const result = dispatch("../work");
    assert.deepEqual(result, {
      status: "handled",
      exitCode: 0,
      stdout:
        "advisory: #12 (dispatch) current=same shadow=unresolved\n" +
        "dispatch-check: ok\naction: none; dispatch verified\n",
      stderr: "",
    });
    const records = readFileSync(join(box.home, "ledger.jsonl"), "utf8")
      .trimEnd()
      .split("\n")
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    assert.deepEqual(
      records.map(({ event, repo, ref: item }) => [event, repo, item]),
      [
        ["select-receipt", "r", ref],
        ["select", "r", ref],
        ["dispatch-check", "r", ref],
      ],
    );
  });
});

void test("dispatch-check refuses a shorthand receipt for a different named repository", () => {
  withCaller({ repoName: "other" }, (box, dispatch) => {
    const before = box.state();
    assert.deepEqual(dispatch("../work"), {
      status: "handled",
      exitCode: 1,
      stdout: "action: pass the same --ref and repository used for select\n",
      stderr: "",
    });
    assert.deepEqual(box.state(), before);
  });
});

void test("dispatch-check defers when the named directory is below the checkout root", () => {
  withCaller({ prepare: ({ work }) => mkdirSync(join(work, "sub")) }, (box, dispatch) => {
    const before = box.state();
    assert.deepEqual(dispatch("../work/sub"), {
      status: "defer",
      reason: "--repo-dir is not the top of a checkout",
    });
    assert.deepEqual(box.state(), before);
  });
});

void test("dispatch-check defers when `..` after a symlink names another directory", () => {
  const prepare: Case["prepare"] = ({ work }) => {
    const base = dirname(work);
    mkdirSync(join(base, "o", "p"), { recursive: true });
    mkdirSync(join(base, "o", "work"));
    symlinkSync(join(base, "o", "p"), join(base, "ln"));
  };
  withCaller({ prepare }, (box, dispatch) => {
    const before = box.state();
    assert.deepEqual(dispatch("../ln/../work"), {
      status: "defer",
      reason: "--repo-dir crosses a symlink",
    });
    assert.deepEqual(box.state(), before);
  });
});

void test("dispatch-check defers when the named path does not decode exactly", () => {
  const prepare: Case["prepare"] = ({ work }) => {
    const base = dirname(work);
    mkdirSync(join(base, "o\uFFFD", "p"), { recursive: true });
    symlinkSync(join(base, "o\uFFFD", "p"), join(base, "ln"));
    mkdirSync(join(base, "o\uFFFD", "work"));
  };
  withCaller({ prepare }, (box, dispatch) => {
    const before = box.state();
    assert.deepEqual(dispatch("../ln/../work"), {
      status: "defer",
      reason: "--repo-dir is not exact text",
    });
    assert.deepEqual(box.state(), before);
  });
});
