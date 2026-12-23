// F15.1-F15.11 and F15.21 rows for one-call landing's admission (`orch_landing_once`) on fakes;
// admission.process.test.ts compares the rest with Python.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Defer } from "../../review/report-text.ts";
import { admissionPath, receiptPreflight } from "../args.ts";
import { landCheckCommand } from "../command.ts";
import type { LandArgs } from "../command.ts";
import type { LandingStop } from "../stop.ts";
import {
  adapterAdmission,
  confirmAdmission,
  confirmReviewedStatus,
  effectCoordinates,
  freshReceipt,
  githubOneCallState,
  LandingSettled,
  PyOSError,
  PyValueError,
  readAdmission,
  removedFromQueue,
  revalidateSettled,
} from "./entry.ts";
import type { Admission, AdmissionPorts, PyJson, PyObject, StateFiles } from "./entry.ts";

const [B, H, X] = ["1a", "2b", "3c"].map((pair) => pair.repeat(20)) as [string, string, string];
const REF = "github.com/o/r#12";
const LEDGER = "/led/ledger.jsonl";
const A: LandArgs = {
  ref: REF,
  target: REF,
  adapter: "/opt/adapter",
  operation: "merge",
  receipt: null,
  write_receipt: null,
  forge_state: null,
  base: B,
  head: H,
  repo: null,
  repo_name: "github.com/o/r",
  _linked_issues: ["github.com/o/r#1"],
};
const ADMISSION: Admission = { ledgerRealpath: LEDGER, raw: A };
const PATH = admissionPath(A, LEDGER);
const dict = (fields: Record<string, PyJson>): PyObject => new Map(Object.entries(fields));
const STATE = dict({
  repo: "github.com/o/r",
  target: REF,
  base: B,
  base_ref: "main",
  head: H,
  merge_queue: true,
  linked_issues: ["github.com/o/r#1"],
  draft: false,
});
const fix = (base: PyJson, head: PyJson) =>
  `fix ${JSON.stringify(["/repo", "github.com/o/r", REF, base, head])}`;

type Event = readonly unknown[];
type Script = Partial<Record<string, (...args: never[]) => unknown>>;

/** The admission's fakes: every call lands in `events`; `script` answers them. */
function setup(script: Script = {}) {
  const events: Event[] = [];
  const lines: string[] = [];
  const call = (name: string, fallback: unknown) =>
    (script[name] as ((...args: unknown[]) => unknown) | undefined) ?? (() => fallback);
  const files: StateFiles = {
    readJson: (path) => {
      events.push(["read", path]);
      return call("read", dict({ head: H, base_ref: "main" }))() as PyJson;
    },
    atomicText: (path, text) => {
      events.push(["write", path, text]);
      call("write", undefined)();
    },
    unlink: () => assert.fail("no unlink"),
    exists: () => false,
    realpath: (path) => path,
    abspath: (path) => path,
    makedirs: () => undefined,
  };
  const ports: AdmissionPorts = {
    files,
    context: { env: { HOME: "/home/u" }, cwd: "/work" },
    out: (line) => lines.push(line),
    forge: (a, operation, current, options = {}) => {
      const head = current === null ? null : (current.get("head") ?? null);
      events.push(["forge", operation, a["target"], head, options.deadline ?? null]);
      return call("forge", dict({ status: "not admitted" }))(operation) as PyJson;
    },
    repoDir: (directory) => (directory === "." ? "/repo" : directory),
    validateEffect: (live) => {
      events.push(["effect", live.get("head")]);
      call("effect", undefined)();
    },
    landingState: (target, options) => {
      events.push(["state", target, options.retryRemoved ?? null, options.deadline ?? null]);
      const got = call("state", [H, "main", "open", ["github.com/o/r#1"]])(options);
      return got as ReturnType<AdmissionPorts["landingState"]>;
    },
    closingIssues: (target, head, baseRef) => {
      events.push(["closing", target, head, baseRef]);
      return call("closing", ["github.com/o/r#1"])() as PyJson[];
    },
    reviewFix: (_a, repoDir, repo, ref, base, head) =>
      `fix ${JSON.stringify([repoDir, repo, ref, base, head])}`,
  };
  return { ports, events, lines };
}

/** `run(ports, a)` on a copy of `a`: what it returned or threw, the copy and the fakes' record. */
function attempt<T>(
  run: (ports: AdmissionPorts, a: Record<string, unknown>) => T,
  a: LandArgs = A,
  script: Script = {},
) {
  const fakes = setup(script);
  const copy: Record<string, unknown> = { ...a };
  try {
    return { got: run(fakes.ports, copy) as unknown, a: copy, ...fakes };
  } catch (error) {
    return { got: error, a: copy, ...fakes };
  }
}

const valueError = (got: unknown, message: string) => {
  assert.ok(got instanceof PyValueError, String(got));
  assert.equal(got.message, message);
};

void test("F15.2 and F15.3: an unreviewed status observes the range; another --head asks for a review fix", () => {
  const seen = attempt((ports, a) =>
    confirmAdmission(ports, a, ADMISSION, "queued", H, "main", null),
  );
  assert.equal(seen.got, undefined);
  assert.deepEqual(seen.a["_observed_landing"], ["queued", H]);
  // Python reads the admission before it looks at the head.
  assert.deepEqual(seen.events, [["read", PATH]]);
  const upper = attempt(
    (ports, a) => confirmAdmission(ports, a, ADMISSION, "merged", H, "main", null),
    { ...A, head: H.toUpperCase() },
  );
  assert.deepEqual(upper.a["_observed_landing"], ["merged", H]);
  const other = attempt(
    (ports, a) => confirmAdmission(ports, a, ADMISSION, "queued", H, "main", null),
    { ...A, head: X },
  );
  valueError(other.got, `queued head ${H} on main does not match the admitted reviewed range`);
  assert.equal(other.a["_landing_recovery"], fix(null, H));
  assert.equal(other.a["_observed_landing"], undefined);
});

void test("F15.4: a reviewed admission that matches is checked, saved and settled", () => {
  const settled = attempt((ports, a) =>
    confirmAdmission(ports, a, ADMISSION, "merged", H, "main", STATE),
  );
  assert.ok(settled.got instanceof LandingSettled);
  assert.equal(settled.got.status, "merged");
  assert.equal(settled.got.message, "merged");
  assert.deepEqual(settled.events, [
    ["effect", H],
    ["write", PATH, `{"head": "${H}", "base_ref": "main"}\n`],
  ]);
  assert.deepEqual(settled.lines, []);
  const unwritable = attempt(
    (ports, a) => confirmAdmission(ports, a, ADMISSION, "queued", H, "main", STATE),
    A,
    { write: () => assert.fail(new PyOSError("EACCES")) },
  );
  assert.ok(unwritable.got instanceof LandingSettled);
  assert.deepEqual(unwritable.lines, [
    "advisory: restore ledger write access to remember the admitted reviewed head",
  ]);
  const guarded = attempt(
    (ports, a) => confirmAdmission(ports, a, ADMISSION, "queued", H, "main", STATE),
    A,
    {
      effect: () => {
        throw new PyValueError("identity changed");
      },
    },
  );
  valueError(guarded.got, "identity changed");
  assert.deepEqual(guarded.events, [["effect", H]]);
  const moved = attempt((ports, a) =>
    confirmAdmission(ports, a, ADMISSION, "queued", H, "dev", STATE),
  );
  valueError(moved.got, `queued head ${H} on dev does not match the admitted reviewed range`);
  assert.equal(moved.a["_landing_recovery"], fix(null, H));
  assert.deepEqual(moved.events, []);
  // `reviewed or _read_admission(...)` reads the file for an empty range, and `_save_admission`'s
  // `current[key]` raises KeyError for a range without head or base_ref: both defer before the write.
  const empty = attempt((ports, a) =>
    confirmAdmission(ports, a, ADMISSION, "queued", H, "main", new Map()),
  );
  assert.ok(empty.got instanceof Defer, String(empty.got));
  assert.deepEqual(empty.events, [
    ["read", PATH],
    ["effect", undefined],
  ]);
  const partial = attempt((ports, a) =>
    confirmAdmission(ports, a, ADMISSION, "queued", H, null, dict({ head: H })),
  );
  assert.ok(partial.got instanceof Defer, String(partial.got));
  assert.deepEqual(partial.events, [["effect", H]]);
});

void test("F15.4: the admission file reads as a dict, else as empty", () => {
  const read = (script: Script) => readAdmission(setup(script).ports, PATH);
  assert.deepEqual(read({}), dict({ head: H, base_ref: "main" }));
  assert.deepEqual(read({ read: () => [1] }), new Map());
  const failing = (error: Error) => ({
    read: () => {
      throw error;
    },
  });
  assert.deepEqual(read(failing(new PyOSError("ENOENT"))), new Map());
  assert.deepEqual(read(failing(new PyValueError("Expecting value"))), new Map());
});

void test("F15.1, F15.5 and F15.6: GitHub's one-call state", () => {
  const queued = { state: () => [H, "main", "queued", ["github.com/o/r#2"]] };
  const github = { ...A, adapter: "github" };
  const changed = attempt(
    (ports, a) => githubOneCallState(ports, a, ADMISSION, { reviewed: STATE }),
    github,
    queued,
  );
  valueError(changed.got, "forge linked issues changed while checking the reviewed range");
  const observed = attempt(
    (ports, a) => githubOneCallState(ports, a, ADMISSION, { deadline: 1005 }),
    github,
    queued,
  );
  assert.deepEqual(observed.got, [H, "main", ["github.com/o/r#2"]]);
  assert.deepEqual(observed.a["_observed_landing"], ["queued", H]);
  assert.deepEqual(observed.events, [
    ["state", REF, null, 1005],
    ["read", PATH],
  ]);
  // Python passes `on_retry_removed` only with a retry id.
  const keys: string[][] = [];
  for (const retry of [null, "ev-1"]) {
    const record = (options: Record<string, unknown>) => {
      keys.push(Object.keys(options).sort());
      return [H, "main", "open", []];
    };
    const a = { ...github, retry_removed: retry };
    attempt((ports, copy) => githubOneCallState(ports, copy, ADMISSION), a, { state: record });
  }
  assert.deepEqual(keys, [
    ["deadline", "retryRemoved", "timeout"],
    ["deadline", "onRetryRemoved", "retryRemoved", "timeout"],
  ]);
  const removed = attempt((ports, a) => githubOneCallState(ports, a, ADMISSION), github, {
    state: () => [H, "main", "removed", dict({ reason: "conflict", id: "ev-1" })],
  });
  valueError(removed.got, "removed from the merge queue: conflict");
  const retry = landCheckCommand(github, ["--retry-removed", "ev-1"], ["head", "base"]);
  assert.equal(removed.a["_landing_recovery"], retry);
  const silent = attempt((ports, a) => githubOneCallState(ports, a, ADMISSION), github, {
    state: () => [H, "main", "removed", dict({})],
  });
  valueError(silent.got, "removed from the merge queue: GitHub supplied no reason");
  assert.equal(silent.a["_landing_recovery"], undefined);
  const closed = attempt((ports, a) => githubOneCallState(ports, a, ADMISSION), github, {
    state: () => [H, "main", "closed", []],
  });
  valueError(closed.got, "the pull request is closed; reopen it before landing");
  // An open PR whose every page showed the retried removal confirms it, on the reviewed range.
  const reopened = {
    state: (options: { onRetryRemoved?: (id: PyJson) => void }) => {
      options.onRetryRemoved?.("ev-1");
      return [H, "main", "open", []];
    },
  };
  const confirmed = attempt(
    (ports, a) => githubOneCallState(ports, a, ADMISSION, { reviewed: STATE }),
    { ...github, retry_removed: "ev-1" },
    reopened,
  );
  assert.deepEqual(confirmed.got, [H, "main", []]);
  assert.equal(confirmed.a["_confirmed_retry_removed"], "ev-1");
  assert.deepEqual(confirmed.events, [["state", REF, "ev-1", null]]);
  const elsewhere = attempt(
    (ports, a) => githubOneCallState(ports, a, ADMISSION, { reviewed: STATE }),
    { ...github, retry_removed: "ev-1" },
    { state: () => [X, "main", "open", []] },
  );
  assert.equal(elsewhere.a["_confirmed_retry_removed"], undefined);
  const odd = attempt((ports, a) => githubOneCallState(ports, a, ADMISSION), {
    ...github,
    target: 7,
  });
  assert.ok(odd.got instanceof Defer);
  assert.deepEqual(odd.events, []);
});

void test("F15.5: a removal without a stable id asks an executable adapter for one", () => {
  const spaced = { ...A, adapter: "/opt/my adapter" };
  for (const id of [null, "", "-x", "a\tb"]) {
    const run = attempt((_ports, a) => removedFromQueue(a, "conflict", id), spaced);
    valueError(
      run.got,
      "removed from the merge queue: conflict; make the adapter report a stable removal_id before retrying",
    );
    assert.equal(run.a["_landing_recovery"], `"\${EDITOR:-vi}" '/opt/my adapter'`);
  }
  const named = attempt((_ports, a) => removedFromQueue(a, "conflict", "r-1"), spaced);
  valueError(named.got, "removed from the merge queue: conflict");
  const retry = landCheckCommand(spaced, ["--retry-removed", "r-1"], ["head", "base"]);
  assert.equal(named.a["_landing_recovery"], retry);
  const strange = attempt((_ports, a) => removedFromQueue(a, "conflict", "é"), spaced);
  assert.ok(strange.got instanceof Defer);
});

void test("F15.7-F15.10: an executable adapter's status", () => {
  const status = (result: PyJson | (() => never), a: LandArgs = A, deadline?: number) =>
    attempt(
      (ports, copy) =>
        adapterAdmission(ports, copy, ADMISSION, STATE, deadline === undefined ? {} : { deadline }),
      a,
      { forge: typeof result === "function" ? result : () => result },
    );
  const failed = status(() => {
    throw new PyValueError("forge adapter status failed: boom");
  });
  valueError(failed.got, "forge adapter status failed: boom");
  assert.equal(failed.a["_landing_recovery"], receiptPreflight(A, LEDGER, [], A));
  const pending = status(dict({ status: "pending", head: H, base_ref: "main" }), A, 1005);
  assert.equal(pending.got, undefined);
  assert.deepEqual(pending.a["_observed_landing"], ["queued", H]);
  assert.deepEqual(pending.events[0], ["forge", "status", REF, H, 1005]);
  const vague = status(dict({ status: "merged", head: "zz", base_ref: "main" }));
  valueError(
    vague.got,
    "make the forge adapter report the queued or merged head and base_ref in status",
  );
  assert.equal(vague.a["_landing_recovery"], receiptPreflight(A, LEDGER, ["--plan"], A));
  const blank = status(dict({ status: "merged", head: H, base_ref: " \t" }));
  assert.equal(blank.a["_landing_recovery"], receiptPreflight(A, LEDGER, ["--plan"], A));
  const other = status(dict({ status: "pending", head: X, base_ref: "main" }));
  valueError(other.got, `forge status head ${X} on main differs from the live PR range`);
  assert.equal(other.a["_landing_recovery"], fix(null, H));
  const removal = dict({ status: "removed", reason: "flaky", removal_id: "r-1" });
  const retried = status(removal, { ...A, retry_removed: "r-1" });
  assert.equal(retried.got, undefined);
  assert.equal(retried.a["_confirmed_retry_removed"], "r-1");
  const removed = status(removal);
  valueError(removed.got, "removed from the merge queue: flaky");
  const unclear = landCheckCommand(A, ["--retry-removed", "r-1"], ["head", "base"]);
  assert.equal(removed.a["_landing_recovery"], unclear);
  const check =
    "check the adapter status operation for this target; it must report not admitted, pending, merged or removed";
  for (const odd of [dict({ status: "removed", reason: "  " }), dict({ status: "?" }), 7]) {
    const run = status(odd);
    valueError(run.got, check);
    assert.equal(run.a["_landing_recovery"], receiptPreflight(A, LEDGER, [], A));
  }
  const fine = status(dict({ status: "not admitted" }));
  assert.equal(fine.got, undefined);
  assert.equal(fine.a["_landing_recovery"], undefined);
});

void test("F15.11: the status of a reviewed one-call landing", () => {
  const reviewed = (
    input: Partial<Parameters<typeof confirmReviewedStatus>[3]>,
    a: LandArgs = A,
    script: Script = {},
  ) =>
    attempt(
      (ports, copy) =>
        confirmReviewedStatus(ports, copy, ADMISSION, {
          current: STATE,
          repoDir: "/checkout",
          required: false,
          repo: "github.com/o/r",
          ref: REF,
          qualifying: null,
          ready: [dict({ base: B, head: H })],
          ...input,
        }),
      a,
      script,
    );
  const missing = reviewed({ ready: [dict({ base: B, head: X })] });
  assert.deepEqual(missing.got, {
    rc: 3,
    action: "hold landing; record a clean review for the observed range",
    recorded: "review-evidence",
    lastReason: "review-evidence",
  });
  assert.equal(
    missing.a["_landing_recovery"],
    `fix ${JSON.stringify(["/checkout", "github.com/o/r", REF, B, H])}`,
  );
  assert.deepEqual(missing.events, []);
  // A required review counts only through the qualifying round.
  const unqualified = reviewed({ required: true, qualifying: dict({}) });
  assert.equal((unqualified.got as LandingStop).recorded, "review-evidence");
  const changed = {
    rc: 3,
    action: "hold landing; forge status changed while checking the reviewed range",
    recorded: "receipt-or-forge",
    lastReason: "receipt-or-forge",
  };
  const qualifying = dict({ review: dict({ base: B, head: H }) });
  const open = reviewed({ required: true, qualifying }, { ...A, adapter: "github" });
  assert.deepEqual(open.got, changed);
  assert.deepEqual(open.events, [["state", REF, null, null]]);
  const failed = reviewed({}, A, {
    forge: () => {
      throw new PyValueError("forge adapter status failed: boom");
    },
  });
  assert.deepEqual(failed.got, {
    ...changed,
    action: "hold landing; forge adapter status failed: boom",
  });
  const settled = reviewed({}, A, {
    forge: () => dict({ status: "merged", head: H, base_ref: "main" }),
  });
  assert.ok(settled.got instanceof LandingSettled);
  const waiting = reviewed({}, { ...A, wait_checks: true, _wait_checks_deadline: 1005 });
  assert.deepEqual(waiting.events[0], ["forge", "status", REF, H, 1005]);
  const loose = reviewed({}, { ...A, wait_checks: "yes", _wait_checks_deadline: 1005 });
  assert.deepEqual(loose.events[0], ["forge", "status", REF, H, null]);
});

void test("F15.21: a cached effect stands only for its original item and range", () => {
  const previous = { status: 0, stdout: "merged\n", stderr: "" };
  const live = dict({ ...Object.fromEntries(STATE), checks: [] });
  const approved = effectCoordinates(STATE);
  const settled = (a: LandArgs, script: Script = {}) =>
    attempt((ports, copy) => revalidateSettled(ports, copy, previous), a, {
      forge: () => live,
      ...script,
    });
  const held = (error: string, retry: string) => ({
    status: 3,
    stdout: `action: hold landing; ${error}; verify the previous outcome before running ${retry}\n`,
    stderr: "",
  });
  const recorded = { ...A, target: "", _approved_range: approved };
  const same = settled(recorded);
  assert.equal(same.got, previous);
  assert.equal(same.a["target"], REF);
  assert.deepEqual(same.events, [["forge", "read", REF, null, null]]);
  const retry = landCheckCommand({ ...recorded, target: REF }, [], ["base", "head"]);
  const moved = settled(recorded, { forge: () => new Map(live).set("head", X) });
  assert.deepEqual(moved.got, held("forge range changed since the recorded operation", retry));
  const unread = settled(recorded, {
    forge: () => {
      throw new PyValueError("forge read failed");
    },
  });
  assert.deepEqual(unread.got, held("forge read failed", retry));
  const lost = settled({ ...recorded, _approved_range: dict({ target: "nope" }) });
  const stray = landCheckCommand(recorded, [], ["base", "head"]);
  assert.deepEqual(
    lost.got,
    held("restore the canonical forge target in the recorded operation", stray),
  );
  assert.deepEqual(lost.events, []);
  const receipt = { ...recorded, receipt: "r.json", operation: "merge" };
  const fresh = settled(receipt, { forge: () => new Map(live).set("head", X) });
  assert.deepEqual(
    fresh.got,
    held(
      "forge range changed since the recorded operation",
      freshReceipt({ ...receipt, target: REF }),
    ),
  );
  // GitHub's range carries the closing references it reads for the live head.
  const github = { ...recorded, adapter: "github" };
  const closing = settled(github, { closing: () => ["github.com/o/r#9"] });
  assert.ok("stdout" in (closing.got as object));
  assert.deepEqual(closing.events.at(-1), ["closing", REF, H, "main"]);
  const checkout = { ...recorded, adapter: "/repo/tools/adapter" };
  const inside = settled(checkout);
  assert.deepEqual(
    inside.got,
    held(
      "run a trusted executable adapter outside the candidate checkout",
      landCheckCommand({ ...checkout, target: REF }, [], ["base", "head"]),
    ),
  );
  assert.deepEqual(inside.events, []);
  const json = settled({ ...recorded, json: true });
  assert.ok(json.got instanceof Defer);
  assert.deepEqual(json.events, []);
});
