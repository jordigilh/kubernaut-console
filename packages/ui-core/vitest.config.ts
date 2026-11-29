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
        "src/**/*.stories.tsx",
        "src/test/**",
        "src/spikes/**",
      ],
      thresholds: {
        lines: 80,
        functions: 80,
        branches: 75,
        statements: 80,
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
