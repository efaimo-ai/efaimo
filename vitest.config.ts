import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { defineConfig } from "vitest/config";

// green keeps verdicts and witnessed runs in a per-user cache folder (src/green/store.ts); the tests get a fresh one
const store = fs.mkdtempSync(path.join(os.tmpdir(), "efaimo-green-store-"));

export default defineConfig({
  test: {
    include: ["test/**/*.test.ts"],
    testTimeout: 30000,
    hookTimeout: 30000,
    env: { EFAIMO_GREEN_STORE: store },
  },
});
