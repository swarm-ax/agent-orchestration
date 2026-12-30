// #1701 F15-R1 and F15-R2 and their kin: an admission Defer comes before the first forge call and
// leaves the namespace as it was, and what the forge answers is decided here.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Defer } from "../../review/report-text.ts";
import { receiptPreflight } from "../args.ts";
import { landCheckCommand, type LandArgs } from "../command.ts";
import {
  A,
  ADMISSION,
  attempt,
  dict,
  H,
  LEDGER,
  REF,
  STATE,
  valueError,
  type Attempt,
} from "./admission-fakes.test.ts";
import {
  LandingInvariant,
  adapterAdmission,
  confirmAdmission,
  effectCoordinates,
  githubOneCallState,
  PyTypeError,
  PyValueError,
  removedFromQueue,
  saveAdmission,
  revalidateSettled,
  type PyJson,
} from "./entry.ts";
import { PyOSError } from "./errors.ts";
import { PyFloat } from "./py-json.ts";

const GITHUB: LandArgs = { ...A, adapter: "github" };
const EDITOR = '"${EDITOR:-vi}" /opt/adapter';
const STABLE = "; make the adapter report a stable removal_id before retrying";
const retry = (a: LandArgs, id: string) =>
  landCheckCommand(a, ["--retry-removed", id], ["head", "base"]);
const typeError = (got: unknown, message: string) => {
  assert.ok(got instanceof PyTypeError, String(got));
  assert.equal(got.message, message);
};
/** A failure that made no forge call, wrote nothing, printed nothing and left `a` as it started. */
const untouched = (
  run: Attempt,
  start: Record<string, unknown>,
  kind: new (...args: never[]) => Error = Defer,
) => {
  assert.ok(run.got instanceof kind, String(run.got));
  assert.deepEqual(run.events, []);
  assert.deepEqual(run.lines, []);
  assert.deepEqual(run.a, start);
};

void test("F15-R1: Python's isprintable decides a non-ASCII removal id", () => {
  for (const id of ["é", "ид", "\u{1F600}", "a b"]) {
    const named = attempt((_ports, a) => removedFromQueue(a, "conflict", id));
    valueError(named.got, "removed from the merge queue: conflict");
    assert.equal(named.a["_landing_recovery"], retry(A, id));
  }
  for (const id of ["\u00a0x", "x\u200b", "a\u2028", "a\u2029", "\ue000"]) {
    const unstable = attempt((_ports, a) => removedFromQueue(a, "conflict", id));
    valueError(unstable.got, "removed from the merge queue: conflict" + STABLE);
    assert.equal(unstable.a["_landing_recovery"], EDITOR);
  }
  const status = attempt((ports, a) => adapterAdmission(ports, a, ADMISSION, STATE), A, {
    forge: () => dict({ status: "removed", reason: "flaky", removal_id: "é" }),
  });
  valueError(status.got, "removed from the merge queue: flaky");
  assert.equal(status.a["_landing_recovery"], retry(A, "é"));
  const github = attempt((ports, a) => githubOneCallState(ports, a, ADMISSION), GITHUB, {
    state: () => [H, "main", "removed", dict({ reason: "CI", id: "ид" })],
  });
  valueError(github.got, "removed from the merge queue: CI");
  assert.equal(github.a["_landing_recovery"], retry(GITHUB, "ид"));
});

void test("F15-R1: Python's str.strip decides a non-ASCII base_ref or reason", () => {
  const status = (answer: Record<string, PyJson>) =>
    attempt((ports, a) => adapterAdmission(ports, a, ADMISSION, STATE), A, {
      forge: () => dict(answer),
    });
  for (const base of ["\u3000", "\x1c\x1f"]) {
    const blank = status({ status: "merged", head: H, base_ref: base });
    valueError(
      blank.got,
      "make the forge adapter report the queued or merged head and base_ref in status",
    );
    assert.equal(blank.a["_landing_recovery"], receiptPreflight(A, LEDGER, ["--plan"]));
  }
  // U+FEFF is no space to Python, though JavaScript's trim drops it.
  const marked = status({ status: "merged", head: H, base_ref: "\ufeff" });
  valueError(marked.got, `forge status head ${H} on \ufeff differs from the live PR range`);
  const moved = status({ status: "merged", head: H, base_ref: "é" });
  valueError(moved.got, `forge status head ${H} on é differs from the live PR range`);
  const spaces = status({ status: "removed", reason: "\u00a0\u2003", removal_id: "r-1" });
  assert.ok(spaces.got instanceof PyValueError);
  assert.ok(spaces.got.message.startsWith("check the adapter status operation"));
  const separator = status({ status: "removed", reason: "\x1c", removal_id: "r-1" });
  assert.ok(separator.got instanceof PyValueError);
  assert.ok(separator.got.message.startsWith("check the adapter status operation"));
  for (const reason of ["冲突", "\ufeff"]) {
    const named = status({ status: "removed", reason, removal_id: "r-1" });
    valueError(named.got, "removed from the merge queue: " + reason);
  }
});

void test("F15-R2: a revalidation defers before it changes the namespace or reads", () => {
  const url = { ...A, target: "https://github.com/o/r/pull/12" };
  const approved = effectCoordinates(STATE);
  // Python compares the recorded draft as an exact int; a JS number past 2**53 lost digits.
  const lossy = { ...url, _approved_range: new Map(approved).set("draft", 2 ** 53 + 2) };
  const listed = { ...url, _approved_range: new Map(approved).set("linked_issues", [2 ** 53 + 2]) };
  // A malformed namespace fails before the read.
  const receipt = { ...url, receipt: 7, _approved_range: approved };
  function refused(run: Attempt, start: Record<string, unknown>) {
    const result = run.got as { status: number; stdout: string };
    assert.equal(result.status, 1);
    const [error, action, end] = result.stdout.split("\n");
    assert.ok((error ?? "").startsWith("error: "));
    assert.ok((action ?? "").startsWith("action: "));
    assert.equal(end, "");
    assert.deepEqual(run.a, start);
  }
  for (const start of [receipt, url]) {
    const run = attempt((p, a) => revalidateSettled(p, a, "previous"), start);
    refused(run, start);
    assert.deepEqual(run.events, []);
  }
  for (const start of [lossy, listed])
    untouched(
      attempt((ports, a) => revalidateSettled(ports, a, "previous"), start),
      start,
    );
  // `expanduser` of another user's home defers in the adapter check, after Python set the target.
  const home = { ...url, adapter: "~other/adapter", _approved_range: approved };
  untouched(
    attempt((ports, a) => revalidateSettled(ports, a, "previous"), home),
    home,
  );
  // An invalid read result cannot replace the cached effect.
  const github = { ...url, _approved_range: approved, adapter: "github" };
  for (const live of [7, dict({ target: 7 }), dict({ target: REF })]) {
    refused(
      attempt((p, a) => revalidateSettled(p, a, "previous"), github, {
        forge: () => live,
      }),
      github,
    );
  }
  const odd = { ...url, _approved_range: approved };
  // What the forge call wrote on the way to its error stays, as on Python's shared namespace.
  const recovered = attempt((ports, a) => revalidateSettled(ports, a, "previous"), odd, {
    forge: (_operation: string, a: Record<string, unknown>) => {
      a["_landing_recovery"] = "edit the adapter";
      throw new PyValueError("make the forge adapter return linked_issues as canonical strings");
    },
  });
  assert.equal((recovered.got as { status: number }).status, 3);
  assert.equal(recovered.a["_landing_recovery"], "edit the adapter");
  assert.equal(recovered.a["target"], REF);
  // An error Python does not catch leaves its namespace changed too.
  const failed = attempt((ports, a) => revalidateSettled(ports, a, "previous"), odd, {
    forge: () => {
      throw new PyOSError("the adapter did not start");
    },
  });
  assert.ok(failed.got instanceof PyOSError, String(failed.got));
  assert.equal(failed.a["target"], REF);
});

void test("F15-R3: missing fields fail before the forge call", () => {
  const unlinked = Object.fromEntries(
    Object.entries(GITHUB).filter(([key]) => key !== "_linked_issues"),
  );
  const cases: [LandArgs, (a: Record<string, unknown>) => Attempt][] = [
    [A, (a) => attempt((p) => saveAdmission(p, ADMISSION, dict({ head: H })), a)],
    [
      unlinked,
      (a) => attempt((p, c) => githubOneCallState(p, c, ADMISSION, { reviewed: STATE }), a),
    ],
    [
      GITHUB,
      (a) =>
        attempt((p, c) => githubOneCallState(p, c, ADMISSION, { reviewed: dict({ head: H }) }), a),
    ],
    [A, (a) => attempt((p, c) => adapterAdmission(p, c, ADMISSION, dict({ head: H })), a)],
    [
      A,
      (a) =>
        attempt((p, c) => adapterAdmission(p, c, ADMISSION, STATE, { reviewed: new Map() }), a),
    ],
    [
      A,
      (a) =>
        attempt(
          (p, c) => adapterAdmission(p, c, ADMISSION, STATE, { reviewed: dict({ base_ref: "m" }) }),
          a,
        ),
    ],
  ];
  for (const [a, run] of cases) untouched(run(a), a, a === unlinked ? Defer : LandingInvariant);
  const mismatch = attempt(
    (p, a) => confirmAdmission(p, a, ADMISSION, "queued", H, "main", STATE),
    { ...A, head: "é" },
  );
  valueError(mismatch.got, `queued head ${H} on main does not match the admitted reviewed range`);
});

void test("F15-R4: a removal reason that is not text raises Python's TypeError", () => {
  const named = attempt((_ports, a) => removedFromQueue(a, 7, "ev-1"), GITHUB);
  typeError(named.got, 'can only concatenate str (not "int") to str');
  assert.equal(named.a["_landing_recovery"], retry(GITHUB, "ev-1"));
  const invalid = { ...A, adapter: 7 };
  untouched(
    attempt((_p, a) => removedFromQueue(a, "conflict", null), invalid),
    invalid,
    LandingInvariant,
  );
  const adapter = attempt((_ports, a) => removedFromQueue(a, 7, null));
  typeError(adapter.got, "unsupported operand type(s) for +=: 'int' and 'str'");
  assert.equal(adapter.a["_landing_recovery"], EDITOR);
  const none = attempt((_ports, a) => removedFromQueue(a, null, null));
  typeError(none.got, "unsupported operand type(s) for +=: 'NoneType' and 'str'");
  // A list extends by the text's characters, then fails the concatenation.
  const listed = attempt((_ports, a) => removedFromQueue(a, ["x"], null));
  typeError(listed.got, 'can only concatenate str (not "list") to str');
  const flag = attempt((_ports, a) => removedFromQueue(a, true, "ev-1"));
  typeError(flag.got, 'can only concatenate str (not "bool") to str');
  const float = attempt((_ports, a) => removedFromQueue(a, new PyFloat(1.5), null));
  typeError(float.got, "unsupported operand type(s) for +=: 'float' and 'str'");
  const state = attempt((ports, a) => githubOneCallState(ports, a, ADMISSION), GITHUB, {
    state: () => [H, "main", "removed", dict({ reason: 7, id: "ev-1" })],
  });
  typeError(state.got, 'can only concatenate str (not "int") to str');
});

void test("F15-R5: the mismatch message prints a branch that is not text as Python's str does", () => {
  const none = attempt((ports, a) =>
    confirmAdmission(ports, a, ADMISSION, "queued", H, null, STATE),
  );
  valueError(none.got, `queued head ${H} on None does not match the admitted reviewed range`);
  const headless = attempt((ports, a) =>
    confirmAdmission(ports, a, ADMISSION, "queued", null, "main", STATE),
  );
  valueError(headless.got, "queued head None on main does not match the admitted reviewed range");
});
