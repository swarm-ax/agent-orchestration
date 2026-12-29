import assert from "node:assert/strict";
import test from "node:test";

import {
  classifyHandlerError,
  noteHandlerError,
  resetHandlerError,
  takeHandlerError,
} from "./handler-error.ts";

const SECRET = "ghp_S3cretTokenValue /home/user/private/key.pem";

await test("classifyHandlerError records Error subclass name without message or stack", () => {
  const err = new TypeError(`cannot read ${SECRET}`);
  assert.deepEqual(classifyHandlerError(err), { errClass: "TypeError" });
  const json = JSON.stringify(classifyHandlerError(err));
  assert.equal(json.includes("S3cret"), false);
  assert.equal(json.includes("/home/user"), false);
  assert.equal(json.includes("at "), false);
});

await test("classifyHandlerError records both class and safe errno code", () => {
  const eacces = Object.assign(new Error(`permission denied: ${SECRET}`), { code: "EACCES" });
  assert.deepEqual(classifyHandlerError(eacces), { errClass: "Error", errCode: "EACCES" });

  class DatabaseError extends Error {
    code = "SQLITE_BUSY";
  }
  const busy = new DatabaseError(`locked ${SECRET}`);
  assert.deepEqual(classifyHandlerError(busy), {
    errClass: "DatabaseError",
    errCode: "SQLITE_BUSY",
  });
});

await test("classifyHandlerError maps non-Error values to NonError without leaking contents", () => {
  for (const value of [SECRET, 42, null, undefined, { code: "EACCES", message: SECRET }]) {
    const info = classifyHandlerError(value);
    assert.deepEqual(info, { errClass: "NonError" });
    assert.equal(JSON.stringify(info).includes("S3cret"), false);
  }
});

await test("classifyHandlerError omits non-errno codes containing paths, spaces, or lowercase", () => {
  for (const badCode of ["/etc/passwd", "not a code", "eacces", "A".repeat(33), "", 123, null]) {
    const err = Object.assign(new Error("boom"), { code: badCode });
    assert.deepEqual(classifyHandlerError(err), { errClass: "Error" }, String(badCode));
  }
});

await test("classifyHandlerError sanitizes unsafe or overlong constructor names", () => {
  const err = new Error("boom");
  Object.defineProperty(err, "constructor", { value: { name: "bad/class name" } });
  assert.deepEqual(classifyHandlerError(err), { errClass: "Error" });

  const longErr = new Error("boom");
  Object.defineProperty(longErr, "constructor", { value: { name: "A".repeat(65) } });
  assert.deepEqual(classifyHandlerError(longErr), { errClass: "Error" });
});

await test("noteHandlerError, takeHandlerError, and resetHandlerError manage the slot", () => {
  resetHandlerError();
  assert.equal(takeHandlerError(), undefined);

  noteHandlerError(Object.assign(new RangeError("secret"), { code: "ENOENT" }));
  assert.deepEqual(takeHandlerError(), { errClass: "RangeError", errCode: "ENOENT" });
  assert.equal(takeHandlerError(), undefined);

  noteHandlerError("secret");
  resetHandlerError();
  assert.equal(takeHandlerError(), undefined);
});
