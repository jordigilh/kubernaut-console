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
        // Documented business-logic coverage floors (production-readiness
        // audit rounds 1-2, 2026-11-27): statements/lines/functions >= 90;
        // branches at the adjudicated 88% floor (remaining gap is
        // presentation-tier render permutations — see the tracked residual
        // issue before raising).
        statements: 90,
        lines: 90,
        functions: 90,
        branches: 88,
        // #167: new/rewritten modules carry the scoped-history business
        // logic and are held to the issue's ≥90% bar (glob-keyed object
        // form; the array form is silently ignored on vitest 5.1.0).
        "src/lib/chat-history-store.ts": { lines: 90, branches: 90, functions: 90, statements: 90 },
        "src/lib/page-chat-session.ts": { lines: 90, branches: 90, functions: 90, statements: 90 },
      },
    },
    server: {
      deps: {
        inline: ["@testing-library/jest-dom"],
      },
    },
  },
});
