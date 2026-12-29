import assert from "node:assert/strict";
import test from "node:test";

import { noteHandlerError, resetHandlerError, takeHandlerError } from "./handler-error.ts";

const SECRET = "ghp_S3cretTokenValue /home/user/private/key.pem";

const classify = (error: unknown) => {
  noteHandlerError(error);
  return takeHandlerError();
};

await test("noteHandlerError records Error subclass name without message or stack", () => {
  const err = new TypeError(`cannot read ${SECRET}`);
  const info = classify(err);
  assert.deepEqual(info, { errClass: "TypeError" });
  const json = JSON.stringify(info);
  assert.equal(json.includes("S3cret"), false);
  assert.equal(json.includes("/home/user"), false);
  assert.equal(json.includes("at "), false);
});

await test("noteHandlerError records both class and safe errno code", () => {
  const eacces = Object.assign(new Error(`permission denied: ${SECRET}`), { code: "EACCES" });
  assert.deepEqual(classify(eacces), { errClass: "Error", errCode: "EACCES" });

  class DatabaseError extends Error {
    code = "SQLITE_BUSY";
  }
  const busy = new DatabaseError(`locked ${SECRET}`);
  assert.deepEqual(classify(busy), {
    errClass: "DatabaseError",
    errCode: "SQLITE_BUSY",
  });
});

await test("noteHandlerError maps non-Error values to NonError without leaking contents", () => {
  const revoked = Proxy.revocable({}, {});
  revoked.revoke();
  for (const value of [
    SECRET,
    42,
    null,
    undefined,
    { code: "EACCES", message: SECRET },
    revoked.proxy,
  ]) {
    const info = classify(value);
    assert.deepEqual(info, { errClass: "NonError" });
    assert.equal(JSON.stringify(info).includes("S3cret"), false);
  }
});

await test("noteHandlerError omits non-errno codes including trailing newlines", () => {
  for (const badCode of [
    "/etc/passwd",
    "not a code",
    "eacces",
    "EACCES\n",
    "A".repeat(33),
    "",
    123,
    null,
  ]) {
    const err = Object.assign(new Error("boom"), { code: badCode });
    assert.deepEqual(classify(err), { errClass: "Error" }, JSON.stringify(badCode));
  }
});

await test("noteHandlerError sanitizes unsafe or overlong constructor names", () => {
  const err = new Error("boom");
  Object.defineProperty(err, "constructor", { value: { name: "bad/class name" } });
  assert.deepEqual(classify(err), { errClass: "Error" });

  const newlineErr = new Error("boom");
  Object.defineProperty(newlineErr, "constructor", { value: { name: "TypeError\n" } });
  assert.deepEqual(classify(newlineErr), { errClass: "Error" });

  const longErr = new Error("boom");
  Object.defineProperty(longErr, "constructor", { value: { name: "A".repeat(65) } });
  assert.deepEqual(classify(longErr), { errClass: "Error" });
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
