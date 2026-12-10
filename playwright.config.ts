import { defineConfig, devices } from "@playwright/test";

const port = process.env.PW_PORT ?? "5199";
const baseURL = `http://127.0.0.1:${port}`;
const webServerCommand =
  process.env.PW_DEV === "1"
    ? `bun run dev:ui --port ${port} --strictPort`
    : process.env.PW_SKIP_BUILD === "1"
      ? `bunx vite preview --host 127.0.0.1 --port ${port} --strictPort`
      : `bun run build && bunx vite preview --host 127.0.0.1 --port ${port} --strictPort`;

export default defineConfig({
  testDir: "./tests/browser",
  testMatch: "**/*.pw.ts",
  outputDir: ".cache/browser-results",
  fullyParallel: true,
  forbidOnly: !!process.env.CI,
  retries: 0,
  use: {
    baseURL,
    locale: "en-US",
    timezoneId: "UTC",
    colorScheme: "light",
    reducedMotion: "reduce",
    permissions: ["clipboard-read", "clipboard-write"],
    screenshot: "only-on-failure",
    trace: "retain-on-failure",
  },
  projects: [
    {
      name: "desktop",
      grep: /@desktop/,
      use: {
        ...devices["Desktop Chrome"],
        viewport: { width: 1280, height: 900 },
        launchOptions: { channel: "chromium" },
      },
    },
    {
      name: "mobile",
      grep: /@mobile/,
      use: {
        ...devices["iPhone 13"],
        defaultBrowserType: "chromium",
        launchOptions: {
          channel: "chromium",
          args: [
            "--blink-settings=primaryPointerType=2,availablePointerTypes=2,primaryHoverType=0,availableHoverTypes=0",
          ],
        },
      },
    },
  ],
  webServer: {
    command: webServerCommand,
    url: `${baseURL}/`,
    reuseExistingServer: !process.env.CI,
  },
});
