#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";

const rootDir = resolve(import.meta.dirname, "..");
const baseUrl = process.env.BASE_URL?.trim() || "https://id.sick7.tech";
const extraArgs = process.argv.slice(2);
const env = { ...process.env, BASE_URL: baseUrl };

const isWin = process.platform === "win32";
const args = ["--dir", "e2e", "run", "smoke", ...(extraArgs.length ? ["--", ...extraArgs] : [])];
const result = isWin
  ? spawnSync("cmd.exe", ["/d", "/s", "/c", "pnpm.cmd", ...args], {
      cwd: rootDir,
      env,
      stdio: "inherit",
    })
  : spawnSync("pnpm", args, {
      cwd: rootDir,
      env,
      stdio: "inherit",
    });

process.exit(result.status ?? 1);
