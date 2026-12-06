#!/usr/bin/env node
/**
 * Bundle security gate.
 * Builds `@hp/web` and scans `apps/web/dist/` for leaked secrets, env names,
 * private key material, direct backend URLs, or live `.env` values.
 *
 * Usage:
 *   pnpm check:bundle
 *   node scripts/check-bundle.mjs --no-build
 */

import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { extname, join, relative, resolve } from "node:path";

const ROOT_DIR = resolve(import.meta.dirname, "..");
const DIST_DIR = join(ROOT_DIR, "apps", "web", "dist");
const ENV_FILE = join(ROOT_DIR, ".env");

const SKIP_BUILD = process.argv.includes("--no-build");
const SCANNABLE_EXTENSIONS = new Set([".html", ".js", ".mjs", ".cjs", ".css", ".json", ".map"]);

const FORBIDDEN_PATTERNS = [
  { name: "JWT_SECRET env name", regex: /\bJWT_SECRET\b/ },
  { name: "GATE_JWT_SECRET env name", regex: /\bGATE_JWT_SECRET\b/ },
  { name: "PEM private key header", regex: /-----BEGIN\s+[A-Z0-9 ]*PRIVATE KEY-----/ },
  { name: "Direct API localhost:3001 URL", regex: /localhost:3001/i },
  { name: "Direct API 127.0.0.1:3001 URL", regex: /127\.0\.0\.1:3001/ },
  { name: "Dev-only /dev/ route in production bundle", regex: /\/dev\//, skipVendor: true },
  { name: "Tamper Lab string in production bundle", regex: /Tamper Lab/i },
];

function runWebBuild() {
  const isWin = process.platform === "win32";
  const result = isWin
    ? spawnSync("cmd.exe", ["/d", "/s", "/c", "pnpm.cmd --filter @hp/web build"], {
        cwd: ROOT_DIR,
        stdio: "inherit",
      })
    : spawnSync("pnpm", ["--filter", "@hp/web", "build"], {
        cwd: ROOT_DIR,
        stdio: "inherit",
      });
  if (result.status !== 0) {
    console.error(`[check:bundle] @hp/web build failed (exit ${result.status ?? 1})`);
    process.exit(result.status ?? 1);
  }
}

function loadEnvSecrets() {
  if (!existsSync(ENV_FILE)) return [];
  const raw = readFileSync(ENV_FILE, "utf8");
  const secrets = [];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq <= 0) continue;
    const key = trimmed.slice(0, eq).trim();
    let value = trimmed.slice(eq + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    // Ignore trivial non-secret values (e.g. ports, booleans, short words).
    if (value.length < 8) continue;
    if (/^(?:true|false|\d+|development|production|localhost)$/i.test(value)) continue;
    secrets.push({ key, value });
  }
  return secrets;
}

function collectFiles(dir, out = []) {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    const stat = statSync(full);
    if (stat.isDirectory()) {
      collectFiles(full, out);
    } else if (SCANNABLE_EXTENSIONS.has(extname(entry).toLowerCase())) {
      out.push(full);
    }
  }
  return out;
}

if (!SKIP_BUILD) {
  runWebBuild();
}

if (!existsSync(DIST_DIR)) {
  console.error(`[check:bundle] Missing dist directory: ${DIST_DIR}`);
  process.exit(1);
}

const files = collectFiles(DIST_DIR);
const envSecrets = loadEnvSecrets();
const findings = [];

for (const file of files) {
  const rel = relative(ROOT_DIR, file).replace(/\\/g, "/");
  const isVendorMediaPipe = rel.startsWith("apps/web/dist/mediapipe/");
  const content = readFileSync(file, "utf8");

  for (const rule of FORBIDDEN_PATTERNS) {
    if (rule.skipVendor && isVendorMediaPipe) continue;
    const match = rule.regex.exec(content);
    if (match) {
      findings.push({
        file: rel,
        rule: rule.name,
        snippet: match[0],
      });
    }
  }

  for (const secret of envSecrets) {
    if (content.includes(secret.value)) {
      findings.push({
        file: rel,
        rule: `.env value leaked (${secret.key})`,
        snippet: "[REDACTED]",
      });
    }
  }
}

if (findings.length > 0) {
  console.error(`[check:bundle] FAILED — found ${findings.length} forbidden leak(s) in apps/web/dist/:`);
  for (const f of findings) {
    console.error(`  - ${f.file}: ${f.rule} (${f.snippet})`);
  }
  process.exit(1);
}

console.log(
  `[check:bundle] PASS — scanned ${files.length} bundle file(s) in apps/web/dist/ (${FORBIDDEN_PATTERNS.length} static rules + ${envSecrets.length} .env value check(s)): 0 leaks found.`,
);
