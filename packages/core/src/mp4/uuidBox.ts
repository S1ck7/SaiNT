/*
 * Proof `uuid` box codec (approach1 1.4 A):
 *   [size u32 BE = 24 + payload][ "uuid" ][ PROOF_UUID_BYTES (16) ][ utf8(canonicalJSON(manifest)) ]
 * appended at EOF; earlier boxes are never modified, so fragment bytes stay identical.
 */
import { PROOF_UUID_BYTES, PROOF_UUID_HEX, type ProofManifest } from "@hp/schema";
import { concatBytes, fromUtf8, utf8 } from "../bytes";
import { canonicalJSON } from "../canonicalJSON";
import { walkTopLevelBoxes, type Mp4Box } from "./boxWalker";

export function encodeProofUuidBox(manifest: ProofManifest): Uint8Array {
  const payload = utf8(canonicalJSON(manifest));
  const box = new Uint8Array(24 + payload.length);
  new DataView(box.buffer).setUint32(0, box.length);
  box.set(utf8("uuid"), 4);
  box.set(PROOF_UUID_BYTES, 8);
  box.set(payload, 24);
  return box;
}

function proofBoxes(mp4: Uint8Array): Mp4Box[] {
  return walkTopLevelBoxes(mp4).boxes.filter((b) => b.type === "uuid" && b.usertype === PROOF_UUID_HEX);
}

/** Removes every proof uuid box (normally just the one at EOF). Other bytes are untouched. */
export function stripProofUuidBox(mp4: Uint8Array): Uint8Array {
  const found = proofBoxes(mp4);
  if (found.length === 0) return mp4;
  const parts: Uint8Array[] = [];
  let off = 0;
  for (const b of found) {
    parts.push(mp4.subarray(off, b.offset));
    off = b.offset + b.size;
  }
  parts.push(mp4.subarray(off));
  return concatBytes(...parts);
}

/** Appends the proof box at EOF (replacing any previous proof box). */
export function appendProofUuidBox(mp4: Uint8Array, manifest: ProofManifest): Uint8Array {
  return concatBytes(stripProofUuidBox(mp4), encodeProofUuidBox(manifest));
}

export type ProofBoxReadResult =
  | { status: "absent" }
  | { status: "malformed"; error: string }
  | { status: "ok"; manifest: ProofManifest; box: Mp4Box };

/** Reads the last proof box. Distinguishes "no box" from "box present but unreadable". */
export function readProofUuidBox(mp4: Uint8Array): ProofBoxReadResult {
  const found = proofBoxes(mp4);
  const box = found[found.length - 1];
  if (!box) return { status: "absent" };
  try {
    const json = fromUtf8(mp4.subarray(box.offset + box.headerSize, box.offset + box.size));
    const manifest = JSON.parse(json) as ProofManifest;
    if (!manifest || typeof manifest !== "object" || !Array.isArray(manifest.chunks)) {
      return { status: "malformed", error: "proof payload is not a ProofManifest" };
    }
    return { status: "ok", manifest, box };
  } catch (e) {
    return { status: "malformed", error: `proof payload unreadable: ${(e as Error).message}` };
  }
}

/** The embedded manifest, or null if stripped (e.g. by social media) or unreadable. */
export function extractProofUuidBox(mp4: Uint8Array): ProofManifest | null {
  const r = readProofUuidBox(mp4);
  return r.status === "ok" ? r.manifest : null;
}
