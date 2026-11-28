import { defineConfig } from "vitest/config";
import react from "@vitejs/plugin-react";

export default defineConfig({
  plugins: [react()],
  test: {
    globals: true,
    environment: "jsdom",
    setupFiles: ["./src/test/setup.ts"],
    include: ["src/**/*.{test,spec}.{ts,tsx}"],
    coverage: {
      provider: "v8",
      reporter: ["text", "lcov"],
      include: ["src/**/*.{ts,tsx}"],
      exclude: [
        "src/**/*.test.{ts,tsx}",
        // Storybook designer demos — validated by the visual-regression lane,
        // not unit tests (itemized in the 2026-11-27 production-readiness
        // audit's exclusion list). NOTE: must be a plain glob; the previous
        // "src/**/*.stories.{tsx}" single-element brace group is treated
        // literally by picomatch and silently matched nothing.
        "src/**/*.stories.tsx",
        "src/test/**",
        "src/spikes/**",
      ],
      thresholds: {
        lines: 80,
        functions: 80,
        branches: 75,
        statements: 80,
      },
    },
    server: {
      deps: {
        inline: ["@testing-library/jest-dom"],
      },
    },
  },
});
