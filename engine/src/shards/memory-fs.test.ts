import { unsafe, type FileInfo, type Opened, type ShardFs } from "./entry.ts";

export type Kind = FileInfo["kind"];
export type Node = {
  kind: Kind;
  uid: number;
  mode: number;
  nlink: number;
  inode: number;
  data: Uint8Array;
};

/** In-memory ShardFs that follows the adapter contract in safe-fs.ts (O_NOFOLLOW, O_NONBLOCK). */
export class MemoryFs implements ShardFs {
  readonly uid = 1000;
  readonly nodes = new Map<string, Node>();
  readonly handles = new Map<number, Node>();
  readonly synced: string[] = [];
  readonly held = new Set<string>();
  opens = 0;
  locks = 0;
  onMissing: (path: string) => void = () => undefined;
  beforeLock: (path: string) => void = () => undefined;
  private counter = 2;

  constructor() {
    this.add("/root", "directory", 0o700);
  }

  add(path: string, kind: Kind, mode: number, extra: Partial<Node> = {}): Node {
    const node = {
      kind,
      uid: this.uid,
      mode,
      nlink: 1,
      inode: this.counter++,
      data: new Uint8Array(),
    };
    Object.assign(node, extra);
    this.nodes.set(path, node);
    return node;
  }

  text(path: string): string {
    return new TextDecoder().decode(this.nodes.get(path)?.data);
  }

  appendRaw(path: string, text: string): void {
    const node = this.nodes.get(path);
    if (node !== undefined) node.data = concat(node.data, new TextEncoder().encode(text));
  }

  lstat(path: string): FileInfo | undefined {
    const node = this.nodes.get(path);
    if (node === undefined) this.onMissing(path);
    return node === undefined ? undefined : info(node);
  }

  mkdir(path: string): boolean {
    if (this.nodes.has(path)) return false;
    if (this.nodes.get(path.slice(0, path.lastIndexOf("/")))?.kind !== "directory")
      throw new Error(`ENOENT ${path}`);
    this.add(path, "directory", 0o700);
    return true;
  }

  open(path: string, intent: "read" | "append"): Opened {
    this.opens++;
    let node = this.nodes.get(path);
    if (node?.kind === "symlink" || node?.kind === "directory") return "refused";
    if (node?.kind === "other" && intent === "append") return "refused";
    if (node === undefined && intent === "read") return "missing";
    node ??= this.add(path, "file", 0o600);
    const handle = this.counter++;
    this.handles.set(handle, node);
    return { handle };
  }

  fstat(handle: number): FileInfo {
    return info(this.node(handle));
  }

  read(handle: number, start: number, length: number): Uint8Array {
    return this.node(handle).data.slice(start, start + length);
  }

  write(handle: number, bytes: Uint8Array): void {
    const node = this.node(handle);
    node.data = concat(node.data, bytes);
  }

  sync(handle: number): void {
    this.synced.push(`fd:${this.node(handle).inode}`);
  }

  syncDir(path: string): void {
    this.synced.push(path);
  }

  close(handle: number): void {
    this.handles.delete(handle);
  }

  directories(path: string): string[] {
    const names: string[] = [];
    for (const [key, node] of this.nodes)
      if (node.kind === "directory" && key.startsWith(`${path}/`))
        if (!key.slice(path.length + 1).includes("/")) names.push(key.slice(path.length + 1));
    return names;
  }

  files(path: string): string[] {
    const names: string[] = [];
    for (const [key, node] of this.nodes)
      if (node.kind === "file" && key.startsWith(`${path}/`))
        if (!key.slice(path.length + 1).includes("/")) names.push(key.slice(path.length + 1));
    return names;
  }

  lock<T>(path: string, expected: FileInfo, _: unknown, critical: () => T): T {
    this.locks++;
    this.beforeLock(path);
    const now = this.lstat(path);
    if (now?.kind !== "file" || now.inode !== expected.inode || now.dev !== expected.dev)
      throw unsafe(path, "changed before the lock opened", `rm ${path}`);
    if (this.held.has(path)) throw new Error(`Cannot lock shard at ${path}; lock_timeout_ms`);
    this.held.add(path);
    try {
      return critical();
    } finally {
      this.held.delete(path);
    }
  }

  digest(bytes: Uint8Array): string {
    return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
  }

  private node(handle: number): Node {
    const node = this.handles.get(handle);
    if (node === undefined) throw new Error("EBADF");
    return node;
  }
}

function info(node: Node): FileInfo {
  const { kind, uid, mode, nlink, inode } = node;
  return { kind, uid, mode, nlink, dev: 1, inode, size: node.data.length };
}

function concat(a: Uint8Array, b: Uint8Array): Uint8Array {
  const out = new Uint8Array(a.length + b.length);
  out.set(a);
  out.set(b, a.length);
  return out;
}
