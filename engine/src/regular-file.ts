import { closeSync, constants, fstatSync, openSync, readFileSync } from "node:fs";

let rpcNoStdin = false;
export const stdinDisabled = (): boolean => rpcNoStdin;
export function setRpcNoStdin(value: boolean): boolean {
  const prior = rpcNoStdin;
  rpcNoStdin = value;
  return prior;
}

let rpcQuery = false;
/** A read-only RPC `query` is being served: it leaves the filesystem untouched. */
export const readOnlyQuery = (): boolean => rpcQuery;
export function setReadOnlyQuery(value: boolean): boolean {
  const prior = rpcQuery;
  rpcQuery = value;
  return prior;
}

// Paths can alias the worker's frame pipe through symlinks or procfs. Check the descriptor
// actually used for the read and never wait for a writer while opening a FIFO.
export function openRegularFile(path: string, flags = constants.O_RDONLY): number {
  if (!rpcNoStdin) return openSync(path, flags);
  const fd = openSync(path, flags | constants.O_NONBLOCK);
  try {
    if (!fstatSync(fd).isFile())
      throw Object.assign(new Error("Not a regular file"), { code: "EINVAL" });
    return fd;
  } catch (error) {
    closeSync(fd);
    throw error;
  }
}

export function readDescriptor(fd: number): Buffer {
  return readFileSync(fd);
}

export function readRegularFile(path: string): Buffer;
export function readRegularFile(path: string, encoding: "utf8"): string;
export function readRegularFile(path: string, encoding?: "utf8"): Buffer | string {
  if (!rpcNoStdin) return encoding ? readFileSync(path, encoding) : readFileSync(path);
  const fd = openRegularFile(path);
  try {
    return encoding ? readFileSync(fd, encoding) : readFileSync(fd);
  } finally {
    closeSync(fd);
  }
}

export {
  accessSync,
  chmodSync,
  closeSync,
  constants,
  existsSync,
  lstatSync,
  openSync,
  fstatSync,
  readSync,
  realpathSync,
  statSync,
} from "node:fs";
