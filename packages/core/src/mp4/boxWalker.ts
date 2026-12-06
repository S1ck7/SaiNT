/*
 * ISO-BMFF top-level box walker (approach1 1.5 M1.1).
 * A "fragment" is the exact byte range from a `moof` box to the end of the next `mdat`
 * (D-009: one moof+mdat pair per 2s chunk). Capture and verification both use these bytes.
 */
import { toHex } from "../bytes";

export interface Mp4Box {
  type: string; // 4 ASCII chars, e.g. "moof"
  offset: number; // absolute offset of the box header
  size: number; // total box size incl. header
  headerSize: number; // 8, 16 (64-bit size) and +16 for uuid boxes
  usertype?: string; // lowercase hex, only for `uuid` boxes
}

export interface BoxWalkResult {
  boxes: Mp4Box[];
  /** Set when the walk stopped early (truncated or corrupt box). Boxes before it are still listed. */
  error: string | null;
}

export interface Mp4Fragment {
  index: number; // position among fragments in the file
  offset: number;
  size: number;
  moof: Mp4Box;
  mdat: Mp4Box;
  bytes: Uint8Array; // view into the input buffer (no copy)
}

function readType(b: Uint8Array, at: number): string {
  return String.fromCharCode(b[at]!, b[at + 1]!, b[at + 2]!, b[at + 3]!);
}

export function walkTopLevelBoxes(bytes: Uint8Array): BoxWalkResult {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const boxes: Mp4Box[] = [];
  let off = 0;
  while (off < bytes.length) {
    if (bytes.length - off < 8) return { boxes, error: `trailing ${bytes.length - off} bytes at offset ${off}` };
    let size = view.getUint32(off);
    const type = readType(bytes, off + 4);
    let headerSize = 8;
    if (size === 1) {
      if (bytes.length - off < 16) return { boxes, error: `truncated 64-bit size at offset ${off}` };
      size = view.getUint32(off + 8) * 2 ** 32 + view.getUint32(off + 12);
      headerSize = 16;
    } else if (size === 0) {
      size = bytes.length - off; // box extends to EOF
    }
    let usertype: string | undefined;
    if (type === "uuid") {
      if (size < headerSize + 16 || off + headerSize + 16 > bytes.length) {
        return { boxes, error: `truncated uuid box at offset ${off}` };
      }
      usertype = toHex(bytes.subarray(off + headerSize, off + headerSize + 16));
      headerSize += 16;
    }
    if (size < headerSize) return { boxes, error: `invalid size ${size} for '${type}' at offset ${off}` };
    if (off + size > bytes.length) return { boxes, error: `box '${type}' at offset ${off} overruns file` };
    boxes.push(usertype === undefined ? { type, offset: off, size, headerSize } : { type, offset: off, size, headerSize, usertype });
    off += size;
  }
  return { boxes, error: null };
}

/** Pairs each `moof` with the following `mdat`. Orphan boxes are skipped. */
export function extractFragments(bytes: Uint8Array, boxes: Mp4Box[] = walkTopLevelBoxes(bytes).boxes): Mp4Fragment[] {
  const out: Mp4Fragment[] = [];
  let moof: Mp4Box | null = null;
  for (const box of boxes) {
    if (box.type === "moof") {
      moof = box;
    } else if (box.type === "mdat" && moof) {
      const end = box.offset + box.size;
      out.push({
        index: out.length,
        offset: moof.offset,
        size: end - moof.offset,
        moof,
        mdat: box,
        bytes: bytes.subarray(moof.offset, end),
      });
      moof = null;
    }
  }
  return out;
}
