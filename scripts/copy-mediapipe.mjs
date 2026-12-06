#!/usr/bin/env node
/*
 * serve MediaPipe from localhost, no runtime CDN.
 * Copies @mediapipe/tasks-vision (ESM bundle + WASM) from apps/web/node_modules into
 * apps/web/public/mediapipe/, and makes sure the face_landmarker model is there
 * (committed to git; downloaded only if missing). Runs automatically before `dev` and `build`
 * of @hp/web. Idempotent and fast: files are copied only when size differs.
 */
import { copyFileSync, existsSync, mkdirSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const pkgDir = join(root, "apps/web/node_modules/@mediapipe/tasks-vision");
const outDir = join(root, "apps/web/public/mediapipe");
const MODEL_URL =
  "https://storage.googleapis.com/mediapipe-models/face_landmarker/face_landmarker/float16/1/face_landmarker.task";

function copyIfChanged(src, dst) {
  if (existsSync(dst) && statSync(dst).size === statSync(src).size) return false;
  mkdirSync(dirname(dst), { recursive: true });
  copyFileSync(src, dst);
  return true;
}

if (!existsSync(pkgDir)) {
  console.error(`[mediapipe] ${pkgDir} not found. Run \`pnpm install\` first.`);
  process.exit(1);
}

let copied = 0;
if (copyIfChanged(join(pkgDir, "vision_bundle.mjs"), join(outDir, "vision_bundle.mjs"))) copied++;
for (const f of readdirSync(join(pkgDir, "wasm"))) {
  if (copyIfChanged(join(pkgDir, "wasm", f), join(outDir, "wasm", f))) copied++;
}

const model = join(outDir, "face_landmarker.task");
if (!existsSync(model)) {
  console.log(`[mediapipe] model missing, downloading ${MODEL_URL}`);
  const res = await fetch(MODEL_URL);
  if (!res.ok) {
    console.error(`[mediapipe] model download failed: HTTP ${res.status}`);
    process.exit(1);
  }
  writeFileSync(model, new Uint8Array(await res.arrayBuffer()));
  copied++;
}

console.log(`[mediapipe] public/mediapipe ready (${copied} file(s) updated)`);
