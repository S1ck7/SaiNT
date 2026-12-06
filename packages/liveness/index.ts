/*
 * @hp/liveness — 3D Iso-Luminant Red/Cyan Photometric Stereo Liveness Engine.
 *
 * Pure maths (`flashScheduleFromSeed`, `PhotometricScorer`, `scorePhotometricLiveness`) are
 * 100% DOM-free and safe to import in Node (apps/api) and browser (apps/web).
 *
 * ============================================================================
 * HOW CAPTURE CALLS @hp/liveness
 * ============================================================================
 *   import { FlashController, CheekTracker, PhotometricScorer, drawCheekOverlay } from "@hp/liveness";
 *
 *   // 1. After POST /api/session/init returns { flash_schedule }:
 *   const flash = new FlashController({
 *     schedule: initRes.flash_schedule,
 *     palette: "max_flux", // D-011 default ("iso_exact" optional)
 *     leftElement: leftPanelRef.current,
 *     rightElement: rightPanelRef.current,
 *   });
 *   const tracker = new CheekTracker();
 *   await tracker.init();
 *   const scorer = new PhotometricScorer(initRes.flash_schedule, { preset: "indoor" });
 *
 *   // 2. Start recording & RAF sampling loop:
 *   flash.start();
 *   function onRaf(now: number) {
 *     const { elapsedMs, polarity } = flash.update(now);
 *     const frame = tracker.processFrame(videoEl, now);
 *     if (frame) {
 *       scorer.addFrame(elapsedMs, frame);
 *       drawCheekOverlay(overlayCtx, overlay.width, overlay.height, frame, polarity);
 *     }
 *   }
 *
 *   // 3. When each 2s fMP4 fragment finishes (onFragment):
 *   const chunkLiveness = scorer.scoreChunk(fragment.start_ms, fragment.end_ms);
 *   // Pass `chunkLiveness` into `chain.append({ ..., liveness: chunkLiveness })`.
 *
 *   // 4. On Stop:
 *   flash.stop();
 *   const { summary, perChunk } = scorer.finalize({ hardwareAttested: false });
 *   // Put `summary` into `ProofManifest.liveness_summary`.
 *
 * ============================================================================
 * HOW GATE MODE / CAPTCHA 2080 CALLS @hp/liveness
 * ============================================================================
 *   import { FlashController, CheekTracker, PhotometricScorer } from "@hp/liveness";
 *   import { GATE_CAPTURE_MS } from "@hp/schema";
 *
 *   // 1. POST /api/session/init with { purpose: "gate", ... } -> { session_id, flash_schedule }
 *   //    (flash_schedule covers GATE_CAPTURE_MS = 5000ms).
 *   const flash = new FlashController({ schedule: initRes.flash_schedule, leftElement, rightElement });
 *   const tracker = new CheekTracker();
 *   await tracker.init();
 *   const scorer = new PhotometricScorer(initRes.flash_schedule, { preset: "indoor" });
 *
 *   // 2. Run RAF loop until `flash.update(now).finished` (5.0s); video stays local & is discarded.
 *   // 3. Stop camera & flash, then finalize:
 *   flash.stop();
 *   const { wholeWindow, summary } = scorer.finalize();
 *   // 4. Sign canonicalJSON({ session_id, liveness: wholeWindow, summary }) with device Ed25519 key
 *   //    and POST to /api/captcha/verify (no video frames ever leave the browser).
 */

export * from "./src/schedule";
export * from "./src/flashController";
export * from "./src/cheekTracker";
export * from "./src/photometricScorer";
export * from "./src/scoring";
export * from "./src/motion";
export * from "./src/acoustic";
export * from "./src/pulse";
export * from "./src/guide";
