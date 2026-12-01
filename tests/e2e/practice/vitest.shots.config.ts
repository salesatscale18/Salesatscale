/** Config for the Simulation room screenshot script (tests/e2e/practice/recipe-shots.test.tsx); not part of `npm test`. */
import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: { alias: { "@": fileURLToPath(new URL("../../..", import.meta.url)) } },
  test: { environment: "node", include: ["tests/e2e/practice/recipe-shots.test.tsx"], testTimeout: 120_000, css: false },
});
