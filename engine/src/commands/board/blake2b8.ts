/** RFC 7693 unkeyed BLAKE2b with `digest_size = 8` (64-bit output). */

const MASK = 0xffff_ffff_ffff_ffffn;

const IV: readonly bigint[] = [
  0x6a09_e667_f3bc_c908n,
  0xbb67_ae85_84ca_a73bn,
  0x3c6e_f372_fe94_f82bn,
  0xa54f_f53a_5f1d_36f1n,
  0x510e_527f_ade6_82d1n,
  0x9b05_688c_2b3e_6c1fn,
  0x1f83_d9ab_fb41_bd6bn,
  0x5be0_cd19_137e_2179n,
];

const SIGMA: readonly (readonly number[])[] = [
  [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15],
  [14, 10, 4, 8, 9, 15, 13, 6, 1, 12, 0, 2, 11, 7, 5, 3],
  [11, 8, 12, 0, 5, 2, 15, 13, 10, 14, 3, 6, 7, 1, 9, 4],
  [7, 9, 3, 1, 13, 12, 11, 14, 2, 6, 5, 10, 4, 0, 15, 8],
  [9, 0, 5, 7, 2, 4, 10, 15, 14, 1, 11, 12, 6, 8, 3, 13],
  [2, 12, 6, 10, 0, 11, 8, 3, 4, 13, 7, 5, 15, 14, 1, 9],
  [12, 5, 1, 15, 14, 13, 4, 10, 0, 7, 6, 3, 9, 2, 8, 11],
  [13, 11, 7, 14, 12, 1, 3, 9, 5, 0, 15, 4, 8, 6, 2, 10],
  [6, 15, 14, 9, 11, 3, 0, 8, 12, 2, 13, 7, 1, 4, 10, 5],
  [10, 2, 8, 4, 7, 6, 1, 5, 15, 11, 9, 14, 3, 12, 13, 0],
  [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15],
  [14, 10, 4, 8, 9, 15, 13, 6, 1, 12, 0, 2, 11, 7, 5, 3],
];

const rotr64 = (value: bigint, shift: bigint): bigint =>
  ((value >> shift) | (value << (64n - shift))) & MASK;

function mix(v: bigint[], a: number, b: number, c: number, d: number, x: bigint, y: bigint): void {
  v[a] = ((v[a] ?? 0n) + (v[b] ?? 0n) + x) & MASK;
  v[d] = rotr64((v[d] ?? 0n) ^ (v[a] ?? 0n), 32n);
  v[c] = ((v[c] ?? 0n) + (v[d] ?? 0n)) & MASK;
  v[b] = rotr64((v[b] ?? 0n) ^ (v[c] ?? 0n), 24n);
  v[a] = ((v[a] ?? 0n) + (v[b] ?? 0n) + y) & MASK;
  v[d] = rotr64((v[d] ?? 0n) ^ (v[a] ?? 0n), 16n);
  v[c] = ((v[c] ?? 0n) + (v[d] ?? 0n)) & MASK;
  v[b] = rotr64((v[b] ?? 0n) ^ (v[c] ?? 0n), 63n);
}

function readU64LE(block: Uint8Array, offset: number): bigint {
  let word = 0n;
  for (let i = 0; i < 8; i++) {
    word |= BigInt(block[offset + i] ?? 0) << BigInt(i * 8);
  }
  return word;
}

const MIX_GROUPS: readonly (readonly [number, number, number, number])[] = [
  [0, 4, 8, 12],
  [1, 5, 9, 13],
  [2, 6, 10, 14],
  [3, 7, 11, 15],
  [0, 5, 10, 15],
  [1, 6, 11, 12],
  [2, 7, 8, 13],
  [3, 4, 9, 14],
];

const wordAt = (arr: readonly bigint[], idx: number): bigint => arr[idx] ?? 0n;

function round(v: bigint[], m: readonly bigint[], s: readonly number[]): void {
  for (let i = 0; i < MIX_GROUPS.length; i++) {
    const group = MIX_GROUPS[i];
    if (group === undefined) continue;
    mix(
      v,
      group[0],
      group[1],
      group[2],
      group[3],
      wordAt(m, s[i * 2] ?? 0),
      wordAt(m, s[i * 2 + 1] ?? 0),
    );
  }
}

function compress(h: bigint[], block: Uint8Array, count: bigint, last: boolean): void {
  const m = Array.from({ length: 16 }, (_, i) => readU64LE(block, i * 8));
  const v = [...h, ...IV];
  v[12] = wordAt(v, 12) ^ (count & MASK);
  v[13] = wordAt(v, 13) ^ ((count >> 64n) & MASK);
  if (last) v[14] = wordAt(v, 14) ^ MASK;
  for (const s of SIGMA) round(v, m, s);
  for (let i = 0; i < 8; i++) {
    h[i] = wordAt(h, i) ^ wordAt(v, i) ^ wordAt(v, i + 8);
  }
}

/** Lowercase hex matching Python's `hashlib.blake2b(data, digest_size=8).hexdigest()`. */
export function blake2b8Hex(text: string): string {
  const bytes = Buffer.from(text, "utf8");
  const h = [...IV];
  h[0] = (h[0] ?? 0n) ^ 0x0101_0008n;
  const block = new Uint8Array(128);
  let offset = 0;
  while (bytes.length - offset > 128) {
    block.set(bytes.subarray(offset, offset + 128));
    offset += 128;
    compress(h, block, BigInt(offset), false);
  }
  block.fill(0);
  block.set(bytes.subarray(offset));
  compress(h, block, BigInt(bytes.length), true);
  let out = "";
  const word = wordAt(h, 0);
  for (let i = 0; i < 8; i++) {
    out += Number((word >> BigInt(i * 8)) & 0xffn)
      .toString(16)
      .padStart(2, "0");
  }
  return out;
}
