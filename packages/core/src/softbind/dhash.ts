const HASH_PATTERN = /^[a-f0-9]{16}$/;

export function isSoftHash(value: unknown): value is string {
  return typeof value === "string" && HASH_PATTERN.test(value);
}

/** Difference hash of a row-major, 9×8 grayscale image. */
export function computeDHash(grayscale: ArrayLike<number>): string {
  if (grayscale.length !== 72) throw new RangeError("dHash requires 9×8 luminance samples");
  let hash = 0n;
  for (let y = 0; y < 8; y++) {
    for (let x = 0; x < 8; x++) {
      const index = y * 9 + x;
      hash = (hash << 1n) | (grayscale[index] > grayscale[index + 1] ? 1n : 0n);
    }
  }
  return hash.toString(16).padStart(16, "0");
}

/** Both inputs are validated 64-bit lowercase hexadecimal hashes. */
export function hammingDistance(left: string, right: string): number {
  let bits = BigInt("0x" + left) ^ BigInt("0x" + right);
  let distance = 0;
  while (bits !== 0n) {
    bits &= bits - 1n;
    distance++;
  }
  return distance;
}
