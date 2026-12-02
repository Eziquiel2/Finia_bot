import path from "node:path";
import { defineConfig } from "vitest/config";

const rootDir = __dirname;

export default defineConfig({
  resolve: {
    alias: {
      "@finia/shared": path.resolve(rootDir, "packages/shared/src/index.ts"),
      "@finia/database": path.resolve(rootDir, "packages/database/src/index.ts"),
      "@finia/domain": path.resolve(rootDir, "packages/domain/src/index.ts"),
      "@finia/ai": path.resolve(rootDir, "packages/ai/src/index.ts"),
      "@finia/integrations": path.resolve(rootDir, "packages/integrations/src/index.ts"),
      "@finia/api": path.resolve(rootDir, "apps/api/src/index.ts"),
      "@finia/worker": path.resolve(rootDir, "apps/worker/src/index.ts")
    }
  },
  test: {
    globals: false,
    environment: "node",
    include: ["tests/**/*.test.ts", "packages/**/*.test.ts", "apps/**/*.test.ts"],
    testTimeout: 30000,
    hookTimeout: 30000,
    fileParallelism: false
  }
});
