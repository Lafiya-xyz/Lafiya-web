import { defineConfig, devices } from "@playwright/test";

// Device-cloud runs (issue #954) drive the critical journeys on real low-end
// Android devices. The cloud provider supplies the browser endpoint, so the
// local webServer is skipped and the device label is passed through for
// device-specific failure labels.
const deviceCloud = process.env.LAFIYA_DEVICE_CLOUD === "1";

// Network-emulation e2e scenarios (issue #610) rely on the Chrome DevTools
// Protocol (`Network.emulateNetworkConditions`), which is only available in
// Chromium. Firefox and WebKit cannot throttle/flap connectivity this way, so
// the suite intentionally runs on Chromium only.
export default defineConfig({
  testDir: "./e2e",
  fullyParallel: false,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 1 : 0,
  workers: 1,
  reporter: process.env.CI ? "github" : "list",
  timeout: 30_000,
  use: {
    baseURL: "http://localhost:3000",
    trace: "on-first-retry",
    screenshot: "only-on-failure",
  },
  webServer: {
    command: "npm run build && npm run start",
    url: "http://localhost:3000",
    reuseExistingServer: !process.env.CI,
    timeout: 120_000,
    env: {
      NEXT_PUBLIC_SUPABASE_URL: "http://127.0.0.1:54321",
      NEXT_PUBLIC_SUPABASE_ANON_KEY:
        "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZS1kZW1vIiwicm9sZSI6ImFub24iLCJleHAiOjE5ODM4MTI5OTZ9.CRXP1A7WOeoJeXxjNni43kdQwgnWNReilDMblYTn_I0",
      SUPABASE_SERVICE_ROLE_KEY:
        "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZS1kZW1vIiwicm9sZSI6InNlcnZpY2Vfcm9sZSIsImV4cCI6MTk4MzgxMjk5Nn0.EGIM96RAZx35lJzdJsyH-qQwv8Hdp7fsn3W0YpN81IU",
      STELLAR_NETWORK_PASSPHRASE: "Test SDF Network ; September 2015",
      SOROBAN_RPC_URL: "https://soroban-testnet.stellar.org",
      LAFIYA_DEPLOYMENT_ENV: "ci",
      ATTESTATION_MODE: "mock",
    },
  },
  projects: [
    { name: "chromium", use: { ...devices["Desktop Chrome"] } },
    {
      // Storage-partitioning / partner-embedding matrix (#1071). Runs with
      // default privacy settings on all three engines so partitioned cookies,
      // service-worker registration and offline reads are exercised in
      // embedded (iframe), popup and SMART launch contexts.
      name: "chromium-partner",
      testMatch: /partner-embedding\/.*\.spec\.ts/,
      use: { ...devices["Desktop Chrome"] },
    },
    {
      name: "webkit-partner",
      testMatch: /partner-embedding\/.*\.spec\.ts/,
      use: { ...devices["Desktop Safari"] },
    },
    {
      name: "firefox-partner",
      testMatch: /partner-embedding\/.*\.spec\.ts/,
      use: { ...devices["Desktop Firefox"] },
    },
    {
      name: "forced-colors",
      testMatch: /forced-colors\/.*\.spec\.ts/,
      use: {
        ...devices["Desktop Chrome"],
        colorScheme: "dark",
        forcedColors: "active",
      },
    },
    {
      // Real low-end Android devices in the device cloud (#954). The provider
      // adapter sets PLAYWRIGHT_WS_ENDPOINT and LAFIYA_DEVICE_LABEL per device.
      name: "device-cloud",
      testMatch: /device-cloud\/.*\.spec\.ts/,
      use: {
        ...devices["Pixel 5"],
        connectOptions: process.env.PLAYWRIGHT_WS_ENDPOINT
          ? { wsEndpoint: process.env.PLAYWRIGHT_WS_ENDPOINT }
          : undefined,
      },
    },
  ],
});
