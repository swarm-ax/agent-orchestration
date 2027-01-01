import { accessSync, closeSync, constants, lstatSync, readSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";

import { requirePlainLock } from "../ledger/lock-probe.ts";
import { openSegment } from "../ledger/reader.ts";
import { deferNow } from "../shared/result.ts";
import { assetsLockPath } from "./lock.ts";
import { checkProbeAccess } from "./probe-caller.ts";

const MAX_ASSETS_BYTES = 1024 * 1024;

export function readCapabilityAssets(path: string, real: string): Buffer {
  const lock = path + ".lock";
  const lockInfo = lstatSync(lock, { throwIfNoEntry: false });
  if (lockInfo !== undefined && !lockInfo.isFile()) deferNow("assets lock needs Python");
  accessSync(lockInfo === undefined ? dirname(path) : lock, constants.W_OK);
  checkProbeAccess(real);

  const segment = openSegment(path, (_kind, reason) => deferNow(reason));
  if (segment === undefined) deferNow("probe needs an existing plain assets file");
  const { fd, stat } = segment;
  try {
    const bound = lstatSync(real, { throwIfNoEntry: false });
    if (bound?.dev !== stat.dev || bound.ino !== stat.ino) deferNow("assets target changed");
    if (stat.size > MAX_ASSETS_BYTES) deferNow("assets are too large for native probe");
    const bytes = Buffer.alloc(stat.size + 1);
    const size = readSync(fd, bytes, 0, bytes.length, null);
    if (size !== stat.size) deferNow("assets changed during the probe");
    return bytes.subarray(0, size);
  } finally {
    closeSync(fd);
  }
}

export function requireReadOnlyCapabilityAssets(
  path: string,
  real: string | undefined,
  snapshot: string | undefined,
  pendingWork: boolean,
): void {
  if (real === undefined || snapshot === undefined || pendingWork)
    deferNow("capability assets refresh needs Python");
  const lock = assetsLockPath(real);
  if (lstatSync(lock, { throwIfNoEntry: false }) === undefined)
    deferNow("capability assets lock needs Python");
  requirePlainLock(lock);
  accessSync(lock, constants.R_OK | constants.W_OK);
  const opened = openSegment(lock, (_kind, reason) => deferNow(reason));
  if (opened === undefined) deferNow("capability assets lock needs Python");
  try {
    const header = Buffer.alloc(20);
    if (
      readSync(opened.fd, header, 0, header.length, 0) !== header.length ||
      header[18] !== 1 ||
      header[19] !== 1
    )
      deferNow("capability assets lock needs Python");
  } finally {
    closeSync(opened.fd);
  }
  const db = new DatabaseSync(`${pathToFileURL(lock).href}?immutable=1`, { readOnly: true });
  try {
    const guards = db.prepare("SELECT id FROM guard").all();
    if (
      db.prepare("PRAGMA user_version").get()?.user_version !== 1 ||
      guards.length !== 1 ||
      guards[0]?.id !== 1
    )
      deferNow("capability assets lock needs Python");
  } finally {
    db.close();
  }
  if (!readCapabilityAssets(path, real).equals(Buffer.from(snapshot, "utf8")))
    deferNow("assets changed during the probe");
}
