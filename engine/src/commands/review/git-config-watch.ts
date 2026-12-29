// Fail-closed semantic `.git/config` + `config.worktree` and scoped ref/packed-refs watch.
import { Buffer } from "node:buffer";
import * as fs from "node:fs";
import { join } from "node:path";

import { pythonRegex } from "../../parity/regex.ts";
import { deferNow } from "../shared/result.ts";
import {
  DEFAULT_JOURNAL_MAX_FILE_BYTES,
  fastFileMatch,
  probeFile,
  type ReadJournal,
} from "./read-journal.ts";

const BIG = { bigint: true } as const;
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const HDR_PLAIN = pythonRegex(String.raw`^\[([A-Za-z0-9.-]+)\]`);
const HDR_SUB = pythonRegex(String.raw`^\[([A-Za-z0-9-]+)[ \t]+"((?:[^"\\\r\n]|\\["\\])*)"\]`);
const KEY_RE = pythonRegex(String.raw`^([A-Za-z][A-Za-z0-9-]*)[ \t]*(=|[#;\r\n]|\Z)`);
const SHA = pythonRegex(String.raw`^[0-9a-f]{40}(?:[0-9a-f]{24})?\r?\n?\Z`);
const SYMREF = pythonRegex(String.raw`^ref: (refs/[^\x00-\x20\x7f~^:?*\[\\]+)\r?\n?\Z`);
const PACKED_REF = pythonRegex(
  String.raw`^([0-9a-f]{40}(?:[0-9a-f]{24})?) (refs/[^\x00-\x20\x7f~^:?*\[\\]+)\Z`,
);
const PEELED = pythonRegex(String.raw`^\^[0-9a-f]{40}(?:[0-9a-f]{24})?\Z`);
const SUB_ESC = pythonRegex(String.raw`\\(["\\])`, "g");
const LINE_SPLIT = pythonRegex(String.raw`\r?\n`);
const IDENTITY_KEYS: Readonly<Record<string, ReadonlySet<string>>> = {
  remote: new Set(["url", "pushurl", "promisor", "partialclonefilter"]),
  url: new Set(["insteadof", "pushinsteadof"]),
  core: new Set(["bare", "worktree", "repositoryformatversion"]),
  extensions: new Set(["worktreeconfig", "refstorage", "partialclone"]),
};
const ESCAPES: Readonly<Record<string, string>> = {
  "\\": "\\",
  '"': '"',
  n: "\n",
  t: "\t",
  b: "\b",
};
const isSpace = (c: string | undefined) => c === " " || c === "\t" || c === "\r" || c === "\n";
function fail(): never {
  return deferNow("unsupported or changed Git checkout");
}

function skipLine(src: string, start: number): number {
  let i = start;
  while (i < src.length && src[i] !== "\n" && src[i] !== "\r") i++;
  return src[i] === "\r" && src[i + 1] === "\n" ? i + 2 : i < src.length ? i + 1 : i;
}

function readEscape(src: string, i: number): { text: string; next: number } | null {
  const nx = src[i + 1];
  if (nx === "\n") return { text: "", next: i + 2 };
  if (nx === "\r" && src[i + 2] === "\n") return { text: "", next: i + 3 };
  const esc = nx === undefined ? undefined : ESCAPES[nx];
  return esc === undefined ? null : { text: esc, next: i + 2 };
}

function parseValue(src: string, start: number): { value: string; next: number } | null {
  let [i, out, space, inQuote] = [start, "", "", false];
  while (src[i] === " " || src[i] === "\t") i++;
  while (i < src.length) {
    const ch = src[i];
    if (ch === "\n" || ch === "\r") return inQuote ? null : { value: out, next: skipLine(src, i) };
    if (!inQuote && (ch === "#" || ch === ";")) return { value: out, next: skipLine(src, i) };
    if (ch === '"')
      [out, space, inQuote, i] = [
        inQuote ? out : out + space,
        inQuote ? space : "",
        !inQuote,
        i + 1,
      ];
    else if (ch === "\\") {
      const esc = readEscape(src, i);
      if (esc === null) return null;
      [out, space, i] = [out + space + esc.text, "", esc.next];
    } else if (!inQuote && (ch === " " || ch === "\t")) [space, i] = [space + ch, i + 1];
    else [out, space, i] = [out + space + ch, "", i + 1];
  }
  return inQuote ? null : { value: out, next: i };
}

function parseSection(rest: string) {
  const hm = HDR_SUB.exec(rest) ?? HDR_PLAIN.exec(rest);
  if (hm?.[1] === undefined) return null;
  const dot = hm[2] === undefined ? hm[1].indexOf(".") : -1;
  const section = (dot < 0 ? hm[1] : hm[1].slice(0, dot)).toLowerCase();
  if (section === "include" || section === "includeif") return null;
  const sub =
    hm[2] !== undefined
      ? hm[2].replaceAll(SUB_ESC, "$1")
      : dot < 0
        ? undefined
        : hm[1].slice(dot + 1).toLowerCase();
  return { section, sub, len: hm[0].length };
}

function parseEntry(src: string, i: number) {
  const km = KEY_RE.exec(src.slice(i));
  if (km?.[1] === undefined) return null;
  const key = km[1].toLowerCase();
  if (km[2] !== "=")
    return { key, val: "\0bool", next: skipLine(src, i + km[0].length - (km[2]?.length ?? 0)) };
  const p = parseValue(src, i + km[0].length);
  return p === null ? null : { key, val: p.value, next: p.next };
}

function decodeText(bytes: Buffer, rejectBom: boolean): string | null {
  if (
    bytes.includes(0) ||
    (rejectBom && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf)
  )
    return null;
  try {
    return utf8.decode(bytes);
  } catch {
    return null;
  }
}

function parseGitConfigSemantic(bytes: Buffer) {
  const src = decodeText(bytes, true);
  if (src === null) return null;
  const entries: [string, string, string, string][] = [];
  const remotes = new Set<string>();
  let [section, sub]: [string | undefined, string | undefined] = [undefined, undefined];
  for (let i = 0; i < src.length;) {
    const ch = src[i];
    if (isSpace(ch)) {
      i++;
      continue;
    }
    if (ch === "#" || ch === ";") {
      i = skipLine(src, i);
      continue;
    }
    if (ch === "[") {
      const h = parseSection(src.slice(i));
      if (h === null) return null;
      [section, sub, i] = [h.section, h.sub, i + h.len];
      if (section === "remote" && sub !== undefined) remotes.add(sub);
      continue;
    }
    const item = section === undefined ? null : parseEntry(src, i);
    if (item === null || section === undefined) return null;
    i = item.next;
    if (IDENTITY_KEYS[section]?.has(item.key) === true)
      entries.push([section, sub ?? "", item.key, item.val]);
  }
  return { fingerprint: JSON.stringify(entries), remotes: [...remotes].sort() };
}

function readPlain(path: string) {
  try {
    const snap = probeFile(path, DEFAULT_JOURNAL_MAX_FILE_BYTES);
    if (snap.kind === "absent") return { kind: "absent" as const };
    return snap.kind === "file" && snap.meta[1] === undefined ? snap : null;
  } catch {
    return null;
  }
}

/** Watches `<commonDir>/config` by semantic content (no raw stat skip!) and `<gitDir>/config.worktree`. */
export function watchGitConfigSemantic(
  journal: ReadJournal,
  commonDir: string,
  gitDir: string,
): { readonly origins: readonly string[]; readonly remotes: readonly string[] } {
  const [cfgPath, wtPath] = [join(commonDir, "config"), join(gitDir, "config.worktree")];
  const [cfg, wt] = [readPlain(cfgPath), readPlain(wtPath)];
  if (cfg === null || wt === null) fail();
  const parsed =
    cfg.kind === "file" ? parseGitConfigSemantic(cfg.bytes) : { fingerprint: "[]", remotes: [] };
  if (parsed === null) fail();
  const origins = [
    ...(cfg.kind === "file" ? [cfg.real] : []),
    ...(wt.kind === "file" ? [wt.real] : []),
  ];
  journal.addCheck(() => {
    const [curCfg, curWt] = [readPlain(cfgPath), readPlain(wtPath)];
    if (curCfg === null || curWt === null || curCfg.kind !== cfg.kind || curWt.kind !== wt.kind)
      return false;
    if (curWt.kind === "file" && wt.kind === "file" && !curWt.bytes.equals(wt.bytes)) return false;
    if (curCfg.kind === "absent") return true;
    const next = parseGitConfigSemantic(curCfg.bytes);
    return next !== null && next.fingerprint === parsed.fingerprint;
  });
  return { origins, remotes: parsed.remotes };
}

function lstatOpt(path: string): fs.BigIntStats | null {
  try {
    return fs.lstatSync(path, BIG);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
}

function parsePacked(bytes: Buffer): Map<string, string> | null {
  const text = decodeText(bytes, false);
  if (text === null) return null;
  const map = new Map<string, string>();
  for (const raw of text.split(LINE_SPLIT)) {
    if (raw === "" || raw.startsWith("#") || PEELED.test(raw)) continue;
    const m = PACKED_REF.exec(raw);
    if (m?.[1] === undefined || m[2] === undefined) return null;
    map.set(m[2], m[1]);
  }
  return map;
}

function readLooseRef(commonDir: string, ref: string) {
  const parts = ref.split("/");
  if (
    parts[0] !== "refs" ||
    ref.includes("..") ||
    ref.includes("@{") ||
    ref.endsWith(".") ||
    parts.some((p) => p === "" || p.startsWith(".") || p.endsWith(".lock")) ||
    ["worktree", "bisect", "rewritten"].includes(parts[1] ?? "")
  )
    return null;
  const leaf = parts.pop() ?? "";
  let dir = commonDir;
  for (const part of parts) {
    const st = lstatOpt((dir = join(dir, part)));
    if (st === null) return { kind: "absent" as const };
    if (st.isSymbolicLink() || !st.isDirectory()) return null;
  }
  return readPlain(join(dir, leaf));
}

function resolveRefChain(
  commonDir: string,
  start: string,
  packed: ReadonlyMap<string, string>,
): string | null {
  const [hops, seen] = [[] as string[], new Set<string>()];
  for (let ref = start; ;) {
    if (seen.size >= 8 || seen.has(ref)) return null;
    seen.add(ref);
    const loose = readLooseRef(commonDir, ref);
    if (loose === null) return null;
    if (loose.kind === "absent")
      return [...hops, `${ref}=${packed.get(ref) ?? "absent"}`].join("\0");
    const text = decodeText(loose.bytes, false);
    if (text === null) return null;
    if (SHA.test(text)) return [...hops, `${ref}=${text.trim()}`].join("\0");
    const target = SYMREF.exec(text)?.[1];
    if (target === undefined) return null;
    hops.push(`${ref}=>${target}`);
    ref = target;
  }
}

const remotesPlain = (commonDir: string): boolean => {
  const st = lstatOpt(join(commonDir, "refs", "remotes"));
  return st === null || (!st.isSymbolicLink() && st.isDirectory());
};

/** Watches HEAD's target, `refs/remotes/<remote>/HEAD` (+ target symref), and `targetRefs`. */
export function watchScopedRefs(
  journal: ReadJournal,
  commonDir: string,
  headBytes: Buffer,
  remotes: readonly string[],
  targetRefs?: readonly string[],
): void {
  if (!remotesPlain(commonDir)) fail();
  const watched = new Set<string>(targetRefs ?? []);
  const headText = utf8.decode(headBytes);
  if (!SHA.test(headText)) watched.add(SYMREF.exec(headText)?.[1] ?? fail());
  for (const remote of remotes) watched.add(`refs/remotes/${remote}/HEAD`);
  const roots = [...watched].sort();
  const packedPath = join(commonDir, "packed-refs");
  const initPacked = readPlain(packedPath);
  if (initPacked === null) fail();
  const initMap =
    initPacked.kind === "file" ? parsePacked(initPacked.bytes) : new Map<string, string>();
  if (initMap === null) fail();
  const snap = (packed: ReadonlyMap<string, string>) => {
    const out = roots.map((r) => resolveRefChain(commonDir, r, packed));
    return out.includes(null) ? null : out.join("\n");
  };
  const expected = snap(initMap);
  if (expected === null) fail();
  journal.addCheck(() => {
    try {
      if (!remotesPlain(commonDir)) return false;
      let map: ReadonlyMap<string, string> | null = initMap;
      const reread =
        (initPacked.kind === "absent" && lstatOpt(packedPath) !== null) ||
        (initPacked.kind === "file" && !fastFileMatch(packedPath, initPacked));
      if (reread) {
        const cur = readPlain(packedPath);
        map = cur === null ? null : cur.kind === "absent" ? new Map() : parsePacked(cur.bytes);
      }
      return map !== null && snap(map) === expected;
    } catch {
      return false;
    }
  });
}
