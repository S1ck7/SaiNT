import { fileURLToPath } from "node:url";
import { defineConfig, devices } from "@playwright/test";
import { fakeMediaChromiumArgs } from "./fakeMedia";

const externalBaseURL = process.env.BASE_URL?.trim();
const baseURL = externalBaseURL || "http://localhost:5173";

export default defineConfig({
  testDir: ".",
  testMatch: "**/*.pw.ts",
  outputDir: "out",
  workers: 1,
  retries: 1,
  timeout: 90_000,
  expect: { timeout: 20_000 },
  reporter: "list",
  use: {
    ...devices["Desktop Chrome"],
    baseURL,
    channel: "chromium",
    acceptDownloads: true,
    permissions: ["camera", "microphone"],
    launchOptions: {
      args: fakeMediaChromiumArgs(),
    },
    screenshot: "only-on-failure",
    trace: "retain-on-failure",
  },
  ...(externalBaseURL
    ? {}
    : {
        webServer: {
          command: "pnpm dev",
          cwd: fileURLToPath(new URL("..", import.meta.url)),
          url: baseURL + "/api/health",
          timeout: 60_000,
          reuseExistingServer: false,
        },
      }),
});
