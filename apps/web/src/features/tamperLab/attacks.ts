import type { TamperAttack } from "@hp/schema";

export type CoreTamperAttack = Exclude<TamperAttack, "tiktok-reencode">;

export interface AttackSpec {
  id: CoreTamperAttack;
  code: string;
  title: string;
  windowLabel: string;
  targetBlockNumber: number; // 1-based human display (#03 -> 3)
  targetChunkIndex: number; // 0-based ChunkProof.index
  minFragments: number;
  simulates: string;
  summary: string;
  buttonLabel: string;
}

export const CORE_TAMPER_ATTACKS: readonly AttackSpec[] = [
  {
    id: "swap-audio",
    code: "ATK-01 // AUDIO",
    title: "Swap Audio @ 00:04",
    windowLabel: "00:04–00:06",
    targetBlockNumber: 3,
    targetChunkIndex: 2,
    minFragments: 3,
    simulates: "Voice clone / dubbed speech",
    summary:
      "Replaces Track 2 audio inside Block #03 with an FFmpeg-synthesized signal while keeping video frames, untouched blocks, and the original EOF uuid proof box intact.",
    buttonLabel: "RUN SWAP AUDIO",
  },
  {
    id: "modify-frame",
    code: "ATK-02 // VIDEO",
    title: "Alter Frame @ 00:04",
    windowLabel: "00:04–00:06",
    targetBlockNumber: 3,
    targetChunkIndex: 2,
    minFragments: 3,
    simulates: "Deepfake overlay / frame edit",
    summary:
      "Re-encodes only Block #03 with an FFmpeg visual overlay while preserving all neighboring 2s fragments byte-for-byte and re-attaching the original EOF uuid box.",
    buttonLabel: "RUN ALTER FRAME",
  },
  {
    id: "splice-cut",
    code: "ATK-03 // SPLICE",
    title: "Splice Cut @ 00:03",
    windowLabel: "00:03–00:04",
    targetBlockNumber: 2,
    targetChunkIndex: 1,
    minFragments: 2,
    simulates: "Deceptive 1-second removal",
    summary:
      "Trims 1.0s out of Block #02 via FFmpeg stream-copy while leaving Blocks #01, #03, and #04 byte-identical and re-appending the original EOF uuid manifest.",
    buttonLabel: "RUN SPLICE CUT",
  },
] as const;

export function getAttackSpec(id: CoreTamperAttack): AttackSpec {
  const found = CORE_TAMPER_ATTACKS.find((a) => a.id === id);
  if (!found) {
    throw new Error(`Unknown core tamper attack: ${id}`);
  }
  return found;
}
