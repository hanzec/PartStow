import { defineConfig } from "@playwright/test";
import path from "node:path";
import os from "node:os";

const e2eDb = path.join(os.tmpdir(), `partstow-e2e-${process.pid}.db`);
const e2ePort = 18765;

export default defineConfig({
  testDir: "./tests/e2e",
  fullyParallel: false,
  workers: 1,
  retries: 0,
  timeout: 60_000,
  use: {
    baseURL: `http://127.0.0.1:${e2ePort}`,
    headless: true,
    launchOptions: {
      executablePath: "/usr/bin/google-chrome",
      args: ["--no-sandbox", "--disable-dev-shm-usage"],
    },
    acceptDownloads: true,
  },
  webServer: {
    command: `rm -f "${e2eDb}" && PARTSTOW_DATABASE_URL="sqlite:///${e2eDb}" uv run partstow serve --host 127.0.0.1 --port ${e2ePort}`,
    cwd: "..",
    url: `http://127.0.0.1:${e2ePort}/health`,
    reuseExistingServer: false,
    timeout: 30_000,
  },
});
